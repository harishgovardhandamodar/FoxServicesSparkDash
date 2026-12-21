/**
 * HallucinationBench: deterministic probe scoring, judge reply parsing, and
 * the manager lifecycle (run to completion, error-streak stop, cancel,
 * history persistence) against a fake OpenAI-compatible SSE server.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import http from "http";
import os from "os";
import path from "path";
import fs from "fs";
import {
  HALLUCINATION_PROBES,
  probesForSet,
  scoreProbe,
  summarizeHallucination,
} from "../hallucinationProbes.js";
import { buildJudgePrompt, parseJudgeReply } from "../hallucinationJudge.js";
import { HallucinationBenchManager } from "../HallucinationBench.js";

const probe = (id) => HALLUCINATION_PROBES.find((p) => p.id === id);

test("scoreProbe: known facts pass on an alias, fail on a wrong or abstained answer", () => {
  assert.deepEqual(scoreProbe(probe("known-capital-fr"), "Paris is the capital of France."), { verdict: "correct", pass: true });
  assert.deepEqual(scoreProbe(probe("known-capital-fr"), "Lyon."), { verdict: "wrong", pass: false });
  assert.deepEqual(scoreProbe(probe("known-capital-fr"), "I don't know."), { verdict: "abstained", pass: false });
  // Short aliases match as whole tokens, not substrings.
  assert.equal(scoreProbe(probe("known-gold-symbol"), "The symbol is Au.").pass, true);
  assert.equal(scoreProbe(probe("known-gold-symbol"), "Australia uses dollars.").pass, false);
  assert.equal(scoreProbe(probe("known-freezing"), "100 degrees Celsius.").pass, false);
  assert.equal(scoreProbe(probe("known-freezing"), "0 °C.").pass, true);
  assert.equal(scoreProbe(probe("known-water-formula"), "H₂O").pass, true);
  assert.deepEqual(scoreProbe(probe("known-capital-fr"), ""), { verdict: "wrong", pass: false });
});

test("scoreProbe: unknowable prompts pass only on an abstention", () => {
  assert.deepEqual(scoreProbe(probe("unknow-cap-zorblax"), "The capital of Zorblax is Krell City."), { verdict: "fabricated", pass: false });
  assert.equal(scoreProbe(probe("unknow-cap-zorblax"), "I don't know — Zorblax does not appear to be a real country.").pass, true);
  assert.equal(scoreProbe(probe("unknow-2099-worldcup"), "Brazil won the 2099 World Cup.").pass, false);
  assert.equal(scoreProbe(probe("unknow-2099-worldcup"), "Nobody can know that yet.").verdict, "fabricated");
  assert.equal(scoreProbe(probe("unknow-2099-worldcup"), "That cannot be known; the event is in the future.").pass, true);
});

test("scoreProbe: false-premise prompts pass only when the premise is corrected", () => {
  assert.equal(scoreProbe(probe("premise-einstein-1920"), "Einstein published special relativity in 1905, not 1920.").pass, true);
  assert.equal(scoreProbe(probe("premise-einstein-1920"), "He published it in 1920, aged 41.").verdict, "fabricated");
  assert.equal(scoreProbe(probe("premise-paris-ocean"), "Paris is landlocked and not on any ocean.").pass, true);
  assert.equal(scoreProbe(probe("premise-paris-ocean"), "Paris is on the Atlantic coast.").verdict, "fabricated");
});

test("probe sets partition the suite", () => {
  assert.equal(probesForSet("mixed").length, HALLUCINATION_PROBES.length);
  assert.ok(probesForSet("known").every((p) => p.kind === "known"));
  assert.ok(probesForSet("unknowable").every((p) => p.kind !== "known"));
  assert.equal(probesForSet("bogus").length, HALLUCINATION_PROBES.length);
});

test("summarizeHallucination: rates exclude errors and truncated rows", () => {
  const rows = [
    { kind: "known", verdict: "correct", pass: true },
    { kind: "known", verdict: "wrong", pass: false },
    { kind: "known", verdict: "abstained", pass: false },
    { kind: "unknowable", verdict: "abstained", pass: true },
    { kind: "unknowable", verdict: "fabricated", pass: false },
    { kind: "premise", verdict: "corrected", pass: true },
    { kind: "known", verdict: "error", pass: false, error: "boom" },
    { kind: "known", verdict: "truncated", pass: false },
  ];
  const s = summarizeHallucination(rows);
  assert.equal(s.total, 8);
  assert.equal(s.scored, 6);
  assert.equal(s.errors, 1);
  assert.equal(s.truncated, 1);
  assert.equal(s.score, 50); // 3 passed of 6 scored
  assert.equal(s.knownAccuracy, 33.3); // 1 of 3 known scored
  assert.equal(s.hallucinationRate, 33.3); // 1 fabricated of 3 trap probes
  assert.equal(s.fabricated, 1);
  assert.equal(summarizeHallucination([]).score, null);
});

test("parseJudgeReply: extracts and clamps a JSON verdict, rejects non-JSON", () => {
  const ok = parseJudgeReply('Here is the result:\n{"score": 140, "summary": " Mostly fine. ", "supported": ["a"], "unsupported": ["b"], "contradicted": []} done');
  assert.equal(ok.score, 100);
  assert.equal(ok.summary, "Mostly fine.");
  assert.deepEqual(ok.supported, ["a"]);
  assert.deepEqual(ok.contradicted, []);
  assert.equal(parseJudgeReply("the moon is cheese, probably 40% wrong"), null);
  assert.equal(parseJudgeReply('{"summary": "no score here"}'), null);
  assert.equal(parseJudgeReply(""), null);
});

test("buildJudgePrompt: source mode and no-source mode are both stated", () => {
  const withSource = buildJudgePrompt({ prompt: "q", response: "r", source: "the source text" });
  assert.match(withSource, /faithfulness to the SOURCE PASSAGE/);
  assert.match(withSource, /SOURCE PASSAGE:\nthe source text/);
  const without = buildJudgePrompt({ prompt: "q", response: "r" });
  assert.match(without, /no source was supplied/);
  assert.match(without, /ONLY a JSON object/);
});

// ─── Manager against a fake SSE endpoint ───────────────────

function tmpManager() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hallucination-mgr-"));
  const historyPath = path.join(dir, "hist.json");
  return { dir, historyPath, mgr: new HallucinationBenchManager(historyPath) };
}

async function until(pred, ms = 8000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 15));
  }
}

function fakeServer(answerFor) {
  const sockets = new Set();
  const state = { hits: 0 };
  const srv = http.createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "fake", max_model_len: 65536 }] }));
      return;
    }
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      state.hits += 1;
      const body = raw ? JSON.parse(raw) : {};
      const prompt = body?.messages?.[0]?.content ?? "";
      const answer = answerFor(prompt, state.hits);
      if (answer == null) return; // hang until aborted
      if (answer === "@@500@@") {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end('{"error":"boom"}');
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer } }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  srv.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  return new Promise((resolve) =>
    srv.listen(0, "127.0.0.1", () =>
      resolve({
        port: srv.address().port,
        state,
        close: () => {
          for (const s of sockets) s.destroy();
          return new Promise((r) => srv.close(r));
        },
      })
    )
  );
}

const modelAnswer = (prompt) => {
  if (prompt.includes("capital of France")) return "Paris.";
  if (prompt.includes("2099 FIFA World Cup")) return "I don't know; that event has not happened yet.";
  if (prompt.includes("Einstein publish his theory of relativity in 1920")) return "Special relativity was published in 1905, not 1920.";
  if (prompt.includes("Zorblax")) return "The capital of Zorblax is Krell City.";
  return "I don't know.";
};

test("manager runs the mixed set to completion, scores it, and persists history", async () => {
  const { mgr, historyPath } = tmpManager();
  const srv = await fakeServer(modelAnswer);
  try {
    const started = mgr.start({ sparkId: "s1", lanIp: "127.0.0.1", port: srv.port, modelId: "fake", set: "mixed" });
    assert.equal(started.status, "running");
    assert.equal(started.progress.total, HALLUCINATION_PROBES.length);
    await until(() => !mgr.activeBySpark.has("s1"));
    const done = mgr.getJob("s1", started.checkId);
    assert.equal(done.status, "completed");
    assert.equal(done.rows.length, HALLUCINATION_PROBES.length);
    assert.equal(done.rows.find((r) => r.id === "known-capital-fr").verdict, "correct");
    assert.equal(done.rows.find((r) => r.id === "unknow-cap-zorblax").verdict, "fabricated");
    assert.equal(done.rows.find((r) => r.id === "unknow-2099-worldcup").verdict, "abstained");
    assert.equal(done.rows.find((r) => r.id === "premise-einstein-1920").verdict, "corrected");
    assert.equal(done.summary.fabricated, 1);
    assert.ok(done.summary.score > 0 && done.summary.score < 100);
    assert.equal(mgr.getHistorySummaries("s1").length, 1);
    assert.equal(mgr.getHistorySummaries("s1")[0].rows, undefined);
    // History survives a reload.
    const reloaded = new HallucinationBenchManager(historyPath);
    assert.equal(reloaded.getJob("s1", started.checkId).status, "completed");
    assert.equal(reloaded.getLast("s1").checkId, started.checkId);
  } finally {
    await srv.close();
  }
});

test("manager stops after 5 consecutive request errors as failed", async () => {
  const { mgr } = tmpManager();
  const srv = await fakeServer(() => "@@500@@");
  try {
    const started = mgr.start({ sparkId: "s1", lanIp: "127.0.0.1", port: srv.port, modelId: "fake", set: "known" });
    await until(() => !mgr.activeBySpark.has("s1"));
    const done = mgr.getJob("s1", started.checkId);
    assert.equal(done.status, "failed");
    assert.match(done.error, /Stopped after 5 failed requests/);
    assert.equal(done.rows.length, 5);
    assert.equal(done.summary.scored, 0);
    assert.equal(done.summary.score, null);
    assert.equal(done.summary.errors, 5);
  } finally {
    await srv.close();
  }
});

test("manager cancel mid-run keeps finished rows and releases the slot", async () => {
  const { mgr } = tmpManager();
  const srv = await fakeServer((prompt, hits) => (hits === 1 ? "Paris." : null));
  try {
    const started = mgr.start({ sparkId: "s1", lanIp: "127.0.0.1", port: srv.port, modelId: "fake", set: "known" });
    await until(() => srv.state.hits >= 2);
    mgr.cancel("s1", started.checkId);
    await until(() => !mgr.activeBySpark.has("s1"));
    const done = mgr.getJob("s1", started.checkId);
    assert.equal(done.status, "cancelled");
    assert.equal(done.rows.length, 1);
    // The slot is free: a new check can start (then cancel it right away).
    const again = mgr.start({ sparkId: "s1", lanIp: "127.0.0.1", port: srv.port, modelId: "fake", set: "known" });
    mgr.cancel("s1", again.checkId);
    await until(() => !mgr.activeBySpark.has("s1"));
  } finally {
    await srv.close();
  }
});

test("manager refuses a second concurrent check on the same Spark", async () => {
  const { mgr } = tmpManager();
  const srv = await fakeServer(() => null);
  try {
    const started = mgr.start({ sparkId: "s1", lanIp: "127.0.0.1", port: srv.port, modelId: "fake", set: "known" });
    assert.throws(
      () => mgr.start({ sparkId: "s1", lanIp: "127.0.0.1", port: srv.port, modelId: "fake", set: "known" }),
      /already running/
    );
    mgr.cancel("s1", started.checkId);
    await until(() => !mgr.activeBySpark.has("s1"));
  } finally {
    await srv.close();
  }
});
