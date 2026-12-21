/**
 * ClusterBenchManager: fabric → prefill → decode orchestration with injected
 * snapshot/stream/fabric fakes, energy integration from the sample series,
 * cancellation, start validation, and interrupted-run recovery.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClusterBenchManager, SCENARIO_PRESETS, clusterScenarioCatalog } from "../ClusterBench.js";

function tmpPaths(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cluster-bench-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, historyPath: path.join(dir, "history.json"), activePath: path.join(dir, "active.json") };
}

const SPARKS = {
  a: { id: "a", name: "Spark A", isLocal: true, lanIp: "10.0.0.2" },
  b: { id: "b", name: "Spark B", isLocal: false, lanIp: "10.0.0.3" },
};

function fakeSnapshot(id) {
  return {
    metrics: {
      gpu: { power: { draw: id === "a" ? 100 : 50 }, vram: { used: 40960, total: 131072 } },
      cpu: { draw: id === "a" ? 20 : 10 },
      memory: { used: 40960, total: 131072 },
      roce: { devices: [{ netdev: "enp1s0f1np1", active: true, rateGbps: 200, rdmaTxBps: 1e9, rdmaRxBps: 2e9 }] },
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeStreamRequest({ delayMs = 120 } = {}) {
  return async (url, body, signal) => {
    await sleep(delayMs);
    if (signal?.aborted) throw new Error("aborted");
    const maxTokens = body?.max_tokens ?? 0;
    const t0 = performance.now();
    if (maxTokens <= 32) return { error: null, totalMs: 50 };
    if (maxTokens === 128) {
      return {
        error: null,
        prefillTokens: 16000,
        prefillTps: 800,
        ttftMs: 20000,
        totalMs: 20100,
        completionTokens: 100,
        content: "filler ended",
      };
    }
    return {
      error: null,
      decodeTokens: 400,
      completionTokens: 400,
      decodeTps: 40,
      prefillTokens: 120,
      ttftMs: 300,
      totalMs: 10300,
      tFirst: t0,
      tLast: t0 + 10000,
      content: "cluster answer",
    };
  };
}

function makeManager(t, over = {}) {
  const { historyPath, activePath } = tmpPaths(t);
  const events = [];
  const mgr = new ClusterBenchManager({
    historyPath,
    activePath,
    getSpark: (id) => SPARKS[id] ?? null,
    getSnapshot: (id) => fakeSnapshot(id),
    streamRequest: fakeStreamRequest(),
    sampleMs: 5,
    getTariff: () => ({ tariff: { mode: "flat", base: 0.3, periods: [] }, currency: "€", timeZone: "UTC" }),
    ...over,
  });
  mgr.setEventSink((kind, job) => events.push({ kind, benchId: job.benchId, status: job.status }));
  // Fabric probe is stubbed at the pair level: no SSH, no python needed.
  mgr._fabricPair = async (from, to) => ({
    from: from.id,
    to: to.id,
    fromIp: "10.100.48.2",
    toIp: "10.100.48.3",
    netdev: "enp1s0f1np1",
    linkRateGbps: 200,
    bytes: 512 * 1024 * 1024,
    seconds: 2.5,
    gbps: 171.8,
    method: "python3 socket bulk transfer",
  });
  return { mgr, events, historyPath, activePath };
}

async function until(fn, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const v = fn();
    if (v) return v;
    await sleep(10);
  }
  throw new Error("condition not met within timeout");
}

const baseConfig = {
  nodeIds: ["a", "b"],
  endpointSparkId: "a",
  port: 8000,
  modelId: "deepseek-v4-flash",
  promptTokens: 16384,
  maxTokens: 400,
  concurrencies: [1, 2],
  suite: ["coding-gen", "summarize-16k"],
  fabric: true,
  host: "10.0.0.2",
  container: { name: "deepseek-v4-flash", image: "vllm/vllm-openai:deepseek-v4-flash", runtime: "docker", id: "abc123" },
  resolveTarget: async () => ({ host: "10.0.0.2", port: 8000 }),
};

test("runs fabric, prefill and decode waves; integrates energy; records samples", async (t) => {
  const { mgr, events } = makeManager(t);
  const job = mgr.start(baseConfig);
  const done = await until(() => {
    const j = mgr.get(job.benchId);
    return j && j.status !== "running" ? j : null;
  });
  assert.equal(done.status, "completed", done.error || "");
  assert.equal(done.config.container.name, "deepseek-v4-flash");
  assert.equal(done.config.container.runtime, "docker");
  const r = done.results;
  assert.equal(r.prefill.prefillTps, 800);
  assert.equal(r.prefill.promptTokens, 16000);
  assert.equal(r.waves.length, 2);
  assert.equal(r.waves[0].streamsOk, 1);
  assert.equal(r.waves[1].streamsOk, 2);
  assert.ok(r.waves[1].aggregateDecodeTps > 0, "aggregate decode over the wave window");
  assert.equal(r.peakDecodeTps > 0, true);
  assert.equal(r.totalCompletionTokens, 100 + 400 * 2 + 400 + 800);
  assert.equal(r.fabric.length, 2);
  assert.equal(r.fabric[0].gbps, 171.8);
  assert.ok(r.energy && r.energy.totalWh > 0, "energy integrated from samples");
  assert.ok(r.energy.byNode.a.coveredMs > 0);
  assert.equal(r.energy.byNode.a.peakMemBytes, 40960 * 1024 * 1024);
  assert.equal(r.scenarios.length, 2);
  assert.equal(r.scenarios[0].id, "coding-gen");
  assert.equal(r.scenarios[0].kind, "coding");
  assert.equal(typeof r.scenarios[0].costEur, "number");
  assert.equal(r.costs.currency, "€");
  assert.equal(typeof r.costs.totalEur, "number");
  assert.equal(r.samples.length, 5);
  assert.equal(r.samples[0].kind, "prefill");
  assert.equal(r.samples[1].kind, "scenario:coding-gen");
  assert.equal(r.samples[1].output, "cluster answer");
  assert.ok(r.series.length >= 2);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "cluster");
  const hist = mgr.listHistory();
  assert.equal(hist.length, 1);
  assert.equal(hist[0].headline.peakDecodeTps, r.peakDecodeTps);
  assert.equal(hist[0].headline.fabricGbps, 171.8);
});

test("catalog includes 512k and 1M summarize scenarios, full preset only", () => {
  const cat = clusterScenarioCatalog();
  const s512 = cat.find((s) => s.id === "summarize-512k");
  const s1m = cat.find((s) => s.id === "summarize-1m");
  assert.equal(s512.promptTokens, 524288);
  assert.equal(s1m.promptTokens, 1000000);
  assert.ok(SCENARIO_PRESETS.full.includes("summarize-512k"));
  assert.ok(SCENARIO_PRESETS.full.includes("summarize-1m"));
  assert.ok(!SCENARIO_PRESETS.standard.includes("summarize-1m"));
  assert.ok(!SCENARIO_PRESETS.quick.includes("summarize-512k"));
});

test("validates nodes and refuses a second concurrent run", async (t) => {
  const { mgr } = makeManager(t, {
    streamRequest: (url, body, signal) =>
      new Promise((_, reject) => {
        if (signal?.aborted) return reject(new Error("aborted"));
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  });
  assert.throws(() => mgr.start({ ...baseConfig, nodeIds: ["a"] }), /at least two/);
  assert.throws(() => mgr.start({ ...baseConfig, nodeIds: ["a", "nope"] }), /Unknown node/);
  assert.throws(() => mgr.start({ ...baseConfig, endpointSparkId: "c" }), /one of the selected/);
  const job = mgr.start(baseConfig);
  assert.throws(() => mgr.start(baseConfig), /already running/);
  assert.equal(mgr.cancel(job.benchId), true);
  const done = await until(() => {
    const j = mgr.get(job.benchId);
    return j && j.status !== "running" ? j : null;
  });
  assert.equal(done.status, "cancelled");
});

test("warmup failure fails the job with the endpoint error", async (t) => {
  const { mgr } = makeManager(t, {
    streamRequest: async () => ({ error: "connect ECONNREFUSED" }),
  });
  const job = mgr.start(baseConfig);
  const done = await until(() => {
    const j = mgr.get(job.benchId);
    return j && j.status !== "running" ? j : null;
  });
  assert.equal(done.status, "failed");
  assert.match(done.error, /warmup failed: connect ECONNREFUSED/);
});

test("recovers an interrupted active checkpoint into history on load", async (t) => {
  const { historyPath, activePath } = tmpPaths(t);
  fs.writeFileSync(
    activePath,
    JSON.stringify({
      benchId: "interrupted-1",
      status: "running",
      config: baseConfig,
      progress: { phase: "decode" },
      createdAt: 1000,
      startedAt: 1000,
    })
  );
  const mgr = new ClusterBenchManager({
    historyPath,
    activePath,
    getSpark: (id) => SPARKS[id] ?? null,
    getSnapshot: () => null,
  });
  const rec = mgr.get("interrupted-1");
  assert.equal(rec.status, "failed");
  assert.match(rec.error, /restart/);
  assert.equal(mgr.listHistory().length, 1);
});
