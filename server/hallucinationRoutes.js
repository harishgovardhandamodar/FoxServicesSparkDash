/**
 * Hallucination tab routes:
 *  - POST   /api/sparks/:id/hallucination          start a live probe check (202)
 *  - GET    /api/sparks/:id/hallucination          { active, last, history }
 *  - GET    /api/sparks/:id/hallucination/:checkId one check (live or saved)
 *  - DELETE /api/sparks/:id/hallucination/:checkId cancel the running check
 *  - DELETE /api/sparks/:id/hallucination/history/:checkId  remove a saved check
 *  - POST   /api/hallucination/judge               score a pasted prompt/response
 *
 * Target resolution (configured ports, SSH tunnels, remote hosts, API keys,
 * bench quotas) lives in server/index.js next to the other benches and is
 * injected here, the same split the data-sources routes use.
 */
import { llmProbeHost } from "./collectors/llmHost.js";
import { showcaseManager } from "./collectors/ShowcaseManager.js";
import { decodeBenchManager } from "./collectors/DecodeBench.js";
import { prefillBenchManager } from "./collectors/PrefillBench.js";
import { fetchModelInfo, qualityBenchManager } from "./collectors/QualityBench.js";
import { hallucinationBenchManager } from "./collectors/HallucinationBench.js";
import {
  JUDGE_PROMPT_MAX_CHARS,
  JUDGE_RESPONSE_MAX_CHARS,
  JUDGE_SOURCE_MAX_CHARS,
  runHallucinationJudge,
} from "./collectors/hallucinationJudge.js";
import { formatLlmBaseUrl } from "../src/shared/llmTarget.js";

/** Refuse while another bench/showcase owns the Spark's model (a judge or probe
 *  call beside a benchmark would measure contention, not the model). */
function hallucinationAllowed(spark, res, manager) {
  if (spark.workerNode) {
    res.status(400).json({ error: "Worker nodes do not expose a local LLM API" });
    return false;
  }
  if (spark.llmMonitoring === false) {
    res.status(400).json({ error: "LLM monitoring is disabled for this Spark" });
    return false;
  }
  if (showcaseManager.getActive(spark.id)) {
    res.status(409).json({ error: "A prompt showcase is already running for this Spark" });
    return false;
  }
  if (decodeBenchManager.getActive(spark.id)) {
    res.status(409).json({ error: "A decode benchmark is already running for this Spark" });
    return false;
  }
  if (prefillBenchManager.getActive(spark.id)) {
    res.status(409).json({ error: "A prefill benchmark is already running for this Spark" });
    return false;
  }
  if (qualityBenchManager.getActive(spark.id)) {
    res.status(409).json({ error: "A quality benchmark is already running for this Spark" });
    return false;
  }
  if (manager.getActive(spark.id)) {
    res.status(409).json({ error: "A hallucination check is already running for this Spark" });
    return false;
  }
  return true;
}

export function registerHallucinationRoutes(app, deps = {}) {
  const {
    getSpark,
    resolveContext,
    consumeBenchQuota,
    consumeJudgeQuota,
    manager = hallucinationBenchManager,
  } = deps;

  app.post("/api/sparks/:id/hallucination", async (req, res) => {
    const spark = getSpark(req.params.id);
    if (!spark) return res.status(404).json({ error: "Spark not found" });
    if (!hallucinationAllowed(spark, res, manager)) return;
    let ctx;
    try {
      ctx = await resolveContext(spark, req.body || {});
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message });
    }
    try {
      if (consumeBenchQuota && !consumeBenchQuota(req, res)) return;
      const check = manager.start({
        sparkId: spark.id,
        lanIp: llmProbeHost(spark),
        port: ctx.port,
        modelId: ctx.modelId,
        set: req.body?.set,
        unit: { id: spark.id, name: spark.name || spark.id },
        apiKey: ctx.target.apiKey,
        resolveTarget: ctx.target.resolveTarget,
      });
      res.status(202).json(check);
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  app.get("/api/sparks/:id/hallucination", (req, res) => {
    const spark = getSpark(req.params.id);
    if (!spark) return res.status(404).json({ error: "Spark not found" });
    res.json({
      active: manager.getActive(spark.id),
      last: manager.getLast(spark.id),
      history: manager.getHistorySummaries(spark.id),
    });
  });

  app.get("/api/sparks/:id/hallucination/:checkId", (req, res) => {
    const spark = getSpark(req.params.id);
    if (!spark) return res.status(404).json({ error: "Spark not found" });
    const check = manager.getJob(spark.id, req.params.checkId);
    if (!check) return res.status(404).json({ error: "Hallucination check not found" });
    res.json(check);
  });

  app.delete("/api/sparks/:id/hallucination/:checkId", (req, res) => {
    const spark = getSpark(req.params.id);
    if (!spark) return res.status(404).json({ error: "Spark not found" });
    const check = manager.cancel(spark.id, req.params.checkId);
    if (!check) return res.status(404).json({ error: "Hallucination check not found" });
    res.json(check);
  });

  app.delete("/api/sparks/:id/hallucination/history/:checkId", (req, res) => {
    const spark = getSpark(req.params.id);
    if (!spark) return res.status(404).json({ error: "Spark not found" });
    const out = manager.deleteRun(spark.id, req.params.checkId);
    if (!out.ok && out.reason === "running") {
      return res.status(409).json({ error: "Cancel the running check before deleting it" });
    }
    if (!out.ok) return res.status(404).json({ error: "Hallucination check not found" });
    res.json({ success: true });
  });

  app.post("/api/hallucination/judge", async (req, res) => {
    const body = req.body || {};
    const spark = getSpark(typeof body.sparkId === "string" ? body.sparkId : "");
    if (!spark) return res.status(404).json({ error: "Spark not found" });
    const prompt = typeof body.prompt === "string" ? body.prompt : "";
    const response = typeof body.response === "string" ? body.response : "";
    const source = typeof body.source === "string" ? body.source : "";
    if (!response.trim()) return res.status(400).json({ error: "Paste the response to check" });
    if (prompt.length > JUDGE_PROMPT_MAX_CHARS) return res.status(400).json({ error: `Prompt is too long (max ${JUDGE_PROMPT_MAX_CHARS} characters)` });
    if (response.length > JUDGE_RESPONSE_MAX_CHARS) return res.status(400).json({ error: `Response is too long (max ${JUDGE_RESPONSE_MAX_CHARS} characters)` });
    if (source.length > JUDGE_SOURCE_MAX_CHARS) return res.status(400).json({ error: `Source passage is too long (max ${JUDGE_SOURCE_MAX_CHARS} characters)` });
    // A judge call beside a bench on the same Spark measures contention; and
    // never while a hallucination check itself is running there.
    if (!hallucinationAllowed(spark, res, manager)) return;
    let ctx;
    try {
      ctx = await resolveContext(spark, body);
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message });
    }
    if (consumeJudgeQuota && !consumeJudgeQuota(req, res)) return;

    let closeTarget = null;
    try {
      const target = await ctx.target.resolveTarget({ signal: AbortSignal.timeout(30_000) });
      closeTarget = typeof target?.close === "function" ? target.close : null;
      const host = target?.host || ctx.target.host || llmProbeHost(spark);
      const port = Number.isInteger(target?.port) ? target.port : ctx.port;
      const tls = target?.tls != null ? Boolean(target.tls) : Boolean(ctx.target.tls);
      const baseUrl = formatLlmBaseUrl({ host, port, tls });
      let modelId = ctx.modelId;
      if (!modelId) {
        const info = await fetchModelInfo(baseUrl, { apiKey: ctx.target.apiKey });
        modelId = info.modelId;
      }
      const verdict = await runHallucinationJudge({
        baseUrl,
        modelId,
        apiKey: ctx.target.apiKey,
        prompt,
        response,
        source,
      });
      res.json({
        ...verdict,
        sparkId: spark.id,
        port: ctx.port,
        unit: { id: spark.id, name: spark.name || spark.id },
      });
    } catch (err) {
      const payload = { error: err?.message || "Judge request failed" };
      if (err?.judgeExcerpt) payload.judgeExcerpt = err.judgeExcerpt;
      return res.status(err?.status || 502).json(payload);
    } finally {
      try {
        closeTarget?.();
      } catch {
        /* closing a tunnel must not mask the outcome */
      }
    }
  });
  return app;
}
