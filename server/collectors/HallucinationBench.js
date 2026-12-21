/**
 * HallucinationBench — live hallucination probes against a served model.
 *
 * One check at a time per Spark, mutually exclusive with the decode / prefill
 * / quality benches (the route additionally refuses while a showcase runs).
 * Probes are sequential at temperature 0 (see hallucinationProbes.js); a run
 * is short, so unlike the quality bench there is no pause/resume — a server
 * restart loses an in-flight check, finished checks are kept in history
 * (30 per Spark) under config/.
 */

import { randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { atomicWrite } from "../util/atomicWrite.js";
import { applyThinkingFlags, round2, runStreamingRequest } from "./LlmStreaming.js";
import { formatLlmBaseUrl } from "../../src/shared/llmTarget.js";
import { decodeBenchManager } from "./DecodeBench.js";
import { prefillBenchManager } from "./PrefillBench.js";
import { fetchModelInfo, qualityBenchManager } from "./QualityBench.js";
import { visibleAnswer } from "./qualitySuite.js";
import {
  HALLUCINATION_MAX_TOKENS,
  HALLUCINATION_REQUEST_SEED,
  HALLUCINATION_SCORING_VERSION,
  PROBE_SUITE_VERSION,
  normalizeHallucinationSet,
  probesForSet,
  scoreProbe,
  summarizeHallucination,
} from "./hallucinationProbes.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "../..");
const HISTORY_PATH =
  process.env.HALLUCINATION_HISTORY_PATH ||
  path.join(ROOT, "config", "hallucination-history.json");

const HISTORY_LIMIT = 30;
const EXCERPT_CHARS = 200;
const REPLY_KEEP_CHARS = 4000;
/** Abort the check after this many back-to-back request errors (endpoint down). */
const MAX_CONSECUTIVE_ERRORS = 5;

export function hallucinationTimeoutMs(maxTokens = HALLUCINATION_MAX_TOKENS) {
  return 120_000 + (Number(maxTokens) || 0) * 150;
}

/** Chat body for one probe (temperature 0, thinking off, short-answer budget). */
export function hallucinationRequestBody(modelId, probe) {
  const body = {
    model: modelId || undefined,
    messages: [{ role: "user", content: probe.prompt }],
    max_tokens: HALLUCINATION_MAX_TOKENS,
    temperature: 0,
    top_p: 1,
    seed: HALLUCINATION_REQUEST_SEED,
    stream: true,
    stream_options: { include_usage: true },
  };
  applyThinkingFlags(body, modelId, false);
  return body;
}

/**
 * One probe against the endpoint. Never throws for a request error — the row
 * carries it — but a parent abort surfaces as an error row too.
 */
export async function runHallucinationProbe({ baseUrl, modelId, apiKey = null, probe, abortSignal = null }) {
  const timeoutMs = hallucinationTimeoutMs();
  const ctrl = new AbortController();
  const onParentAbort = () => ctrl.abort();
  if (abortSignal) {
    if (abortSignal.aborted) ctrl.abort();
    else abortSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  const t0 = performance.now();
  try {
    const result = await runStreamingRequest(
      `${baseUrl}/v1/chat/completions`,
      hallucinationRequestBody(modelId, probe),
      ctrl.signal,
      { collectContent: true, debug: true, retryOnThinking400: true, thinking: false, apiKey }
    );
    const answer = visibleAnswer(String(result.answer || ""));
    const row = {
      id: probe.id,
      kind: probe.kind,
      prompt: probe.prompt,
      expected: probe.expected,
      verdict: "wrong",
      pass: false,
      excerpt: null,
      reply: null,
      finishReason: result.finishReason || null,
      completionTokens: Number(result.usage?.completionTokens ?? result.completionTokens) || 0,
      promptTokens: Number(result.usage?.promptTokens ?? result.prefillTokens) || 0,
      durationMs: round2(performance.now() - t0),
      error: null,
    };
    if (timedOut) {
      row.verdict = "error";
      row.error = `Timed out after ${Math.round(timeoutMs / 1000)}s`;
      return row;
    }
    if (result.error) {
      row.verdict = "error";
      row.error = String(result.error);
      return row;
    }
    const s = scoreProbe(probe, answer);
    row.verdict = s.verdict;
    row.pass = s.pass;
    // Cut off by max_tokens before committing: not measured, not failed
    // (the quality bench's rule). A pass that committed still counts.
    if (!s.pass && result.finishReason === "length") row.verdict = "truncated";
    const compact = answer.replace(/\s+/g, " ").trim();
    row.excerpt = compact.length <= EXCERPT_CHARS ? compact : `${compact.slice(0, EXCERPT_CHARS)}…`;
    if (!s.pass) row.reply = answer.length <= REPLY_KEEP_CHARS ? answer : `${answer.slice(0, REPLY_KEEP_CHARS)}…`;
    return row;
  } finally {
    clearTimeout(timer);
    if (abortSignal) abortSignal.removeEventListener("abort", onParentAbort);
  }
}

function publicCheck(check) {
  return {
    checkId: check.checkId,
    sparkId: check.sparkId,
    status: check.status,
    startedAt: check.startedAt,
    completedAt: check.completedAt,
    config: { ...check.config },
    progress: { ...check.progress },
    summary: check.summary ? { ...check.summary } : null,
    rows: check.rows,
    unit: check.unit ?? null,
    error: check.error,
    durationMs: (check.completedAt != null ? check.completedAt : Date.now()) - check.startedAt,
  };
}

function checkSummary(check) {
  const { rows, ...rest } = publicCheck(check);
  return { ...rest, rowCount: rows.length };
}

export class HallucinationBenchManager {
  /**
   * @param {string} historyPath
   * @param {{ runProbe?: Function }} [deps] runProbe overrides the live request
   *   (tests); defaults to runHallucinationProbe.
   */
  constructor(historyPath = HISTORY_PATH, deps = {}) {
    this.historyPath = historyPath;
    this._runProbe = typeof deps.runProbe === "function" ? deps.runProbe : runHallucinationProbe;
    /** @type {Map<string, object>} checkId → in-flight/finished-live check */
    this.jobs = new Map();
    /** @type {Map<string, string>} sparkId → checkId */
    this.activeBySpark = new Map();
    /** @type {Map<string, object[]>} sparkId → finished checks, newest first */
    this.historyBySpark = new Map();
    this._loadHistory();
  }

  _loadHistory() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.historyPath, "utf8"));
      if (parsed && typeof parsed === "object") {
        for (const [sparkId, list] of Object.entries(parsed)) {
          if (Array.isArray(list)) this.historyBySpark.set(sparkId, list.filter((c) => c && c.checkId));
        }
      }
    } catch {
      /* no history yet */
    }
  }

  _saveHistory() {
    try {
      const out = {};
      for (const [sparkId, list] of this.historyBySpark.entries()) out[sparkId] = list;
      atomicWrite(this.historyPath, JSON.stringify(out), 0o600);
    } catch (err) {
      console.warn("[HallucinationBench] failed to save history:", err?.message || err);
    }
  }

  _assertUnitFree(sparkId) {
    if (this.activeBySpark.has(sparkId)) {
      const err = new Error("A hallucination check is already running for this Spark");
      err.status = 409;
      throw err;
    }
    if (decodeBenchManager.getActive(sparkId)) {
      const err = new Error("A decode benchmark is already running for this Spark");
      err.status = 409;
      throw err;
    }
    if (prefillBenchManager.getActive(sparkId)) {
      const err = new Error("A prefill benchmark is already running for this Spark");
      err.status = 409;
      throw err;
    }
    if (qualityBenchManager.getActive(sparkId)) {
      const err = new Error("A quality benchmark is already running for this Spark");
      err.status = 409;
      throw err;
    }
  }

  /**
   * @param {{ sparkId: string, lanIp: string, port: number, modelId?: string|null,
   *   apiKey?: string|null, resolveTarget?: Function|null, set?: string,
   *   unit?: { id: string, name: string }|null }} opts
   */
  start(opts) {
    const { sparkId, lanIp, port, modelId = null, apiKey = null, resolveTarget = null, unit = null } = opts;
    this._assertUnitFree(sparkId);
    const p = Number(port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      const err = new Error("Invalid LLM port");
      err.status = 400;
      throw err;
    }
    const set = normalizeHallucinationSet(opts.set);
    const probes = probesForSet(set);
    const check = {
      checkId: randomUUID(),
      sparkId,
      status: "running",
      startedAt: Date.now(),
      completedAt: null,
      config: {
        port: p,
        modelId: modelId || null,
        set,
        probeSuiteVersion: PROBE_SUITE_VERSION,
        scoringVersion: HALLUCINATION_SCORING_VERSION,
      },
      progress: { done: 0, total: probes.length, message: "Starting…" },
      summary: null,
      rows: [],
      unit: unit && typeof unit === "object" && unit.id ? { id: String(unit.id), name: String(unit.name || unit.id) } : { id: sparkId, name: sparkId },
      error: null,
      _abort: new AbortController(),
      _apiKey: apiKey != null && String(apiKey).trim() ? String(apiKey).trim() : null,
      _resolveTarget: typeof resolveTarget === "function" ? resolveTarget : null,
      _closeTarget: null,
      _probes: probes,
    };
    this.jobs.set(check.checkId, check);
    this.activeBySpark.set(sparkId, check.checkId);
    this._run(check, lanIp).catch((err) => {
      check.error = err?.message || String(err);
      this._finish(check, check._abort.signal.aborted ? "cancelled" : "failed");
    });
    return publicCheck(check);
  }

  async _run(check, lanIp) {
    const signal = check._abort.signal;
    let host = lanIp;
    let port = check.config.port;
    let tls = false;
    try {
      if (typeof check._resolveTarget === "function") {
        check.progress.message = "Connecting to LLM…";
        const target = await check._resolveTarget({
          onStatus: (msg) => {
            if (typeof msg === "string" && msg) check.progress.message = msg;
          },
          signal,
        });
        host = target?.host || host;
        port = Number.isInteger(target?.port) ? target.port : port;
        if (target?.tls != null) tls = Boolean(target.tls);
        check._closeTarget = typeof target?.close === "function" ? target.close : null;
      }
      const baseUrl = formatLlmBaseUrl({ host, port, tls });

      if (!signal.aborted && !check.config.modelId) {
        const info = await fetchModelInfo(baseUrl, { apiKey: check._apiKey, signal });
        if (info.modelId) check.config.modelId = info.modelId;
      }

      let consecutiveErrors = 0;
      for (const probe of check._probes) {
        if (signal.aborted) break;
        check.progress.message = `Probing (${check.rows.length + 1}/${check._probes.length})…`;
        const row = await this._runProbe({
          baseUrl,
          modelId: check.config.modelId,
          apiKey: check._apiKey,
          probe,
          abortSignal: signal,
        });
        if (signal.aborted) break;
        check.rows.push(row);
        check.progress.done = check.rows.length;
        if (row.error) {
          consecutiveErrors += 1;
          if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            check.error = `Stopped after ${MAX_CONSECUTIVE_ERRORS} failed requests in a row — is the model still serving?`;
            check.progress.message = "Stopped: endpoint not answering";
            break;
          }
        } else {
          consecutiveErrors = 0;
        }
      }
      check.summary = summarizeHallucination(check.rows);
      if (signal.aborted) {
        check.error = check.error || "Cancelled";
        this._finish(check, "cancelled");
      } else if (check.error) {
        this._finish(check, "failed");
      } else {
        this._finish(check, "completed");
      }
    } catch (err) {
      check.error = err?.message || String(err);
      this._finish(check, signal.aborted ? "cancelled" : "failed");
    } finally {
      try {
        check._closeTarget?.();
      } catch {
        /* closing a tunnel must not mask the outcome */
      }
    }
  }

  _finish(check, status) {
    if (check.status !== "running") return;
    check.status = status;
    check.completedAt = Date.now();
    check.progress.message = status === "completed" ? "Done" : status === "cancelled" ? "Cancelled" : "Failed";
    if (!check.summary) check.summary = summarizeHallucination(check.rows);
    this.activeBySpark.delete(check.sparkId);
    const record = publicCheck(check);
    const list = this.historyBySpark.get(check.sparkId) || [];
    this.historyBySpark.set(check.sparkId, [record, ...list].slice(0, HISTORY_LIMIT));
    this._saveHistory();
    this.jobs.delete(check.checkId);
  }

  getActive(sparkId) {
    const id = this.activeBySpark.get(sparkId);
    const job = id ? this.jobs.get(id) : null;
    return job ? publicCheck(job) : null;
  }

  activeCount() {
    return this.activeBySpark.size;
  }

  getLast(sparkId) {
    const active = this.getActive(sparkId);
    if (active) return active;
    return this.historyBySpark.get(sparkId)?.[0] ?? null;
  }

  getHistorySummaries(sparkId) {
    return (this.historyBySpark.get(sparkId) || []).map((c) => checkSummary(c));
  }

  getJob(sparkId, checkId) {
    const live = this.jobs.get(checkId);
    if (live && live.sparkId === sparkId) return publicCheck(live);
    return this.historyBySpark.get(sparkId)?.find((c) => c.checkId === checkId) ?? null;
  }

  cancel(sparkId, checkId) {
    const live = this.jobs.get(checkId);
    if (live && live.sparkId === sparkId && live.status === "running") {
      live.progress.message = "Cancelling…";
      live._abort.abort();
      return publicCheck(live);
    }
    return this.getJob(sparkId, checkId);
  }

  deleteRun(sparkId, checkId) {
    if (this.activeBySpark.get(sparkId) === checkId) return { ok: false, reason: "running" };
    const list = this.historyBySpark.get(sparkId) || [];
    const next = list.filter((c) => c.checkId !== checkId);
    if (next.length === list.length) return { ok: false, reason: "missing" };
    this.historyBySpark.set(sparkId, next);
    this._saveHistory();
    return { ok: true };
  }
}

export const hallucinationBenchManager = new HallucinationBenchManager();
