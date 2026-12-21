import { test } from "node:test";
import { strict as assert } from "node:assert";
import fs from "fs";
import os from "os";
import path from "path";
import { LlmTokenLedger } from "../LlmTokenLedger.js";
import {
  FoxServicesTokenSource,
  allocateProportionally,
  buildExternalBackfill,
  createFoxServicesTokenRuntime,
  parseFoxServicesUrls,
  rowsToCredits,
  sanitizeUsageRow,
} from "../FoxServicesTokens.js";

const NOW = Date.UTC(2026, 9, 7, 15, 0);
const NOW_SEC = NOW / 1000;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "fox-services-tokens-"));
}

function makeFakeFoxServices(initialRows) {
  const rows = [...initialRows];
  const calls = [];
  let nowSec = NOW_SEC;
  const json = (data) => ({ ok: true, status: 200, json: async () => data });
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const u = new URL(String(url));
    if (u.pathname === "/api/usage/history") {
      const limit = Number(u.searchParams.get("limit") || 200);
      const sorted = [...rows]
        .sort((a, b) => b.id - a.id)
        .slice(0, limit)
        .map((r) => ({
          id: r.id,
          ts: r.ts,
          model: r.model,
          prompt_tokens: r.promptTokens,
          completion_tokens: r.completionTokens,
        }));
      return json({ usage: sorted, count: sorted.length });
    }
    if (u.pathname === "/api/stats/analytics") {
      let p = 0;
      let c = 0;
      const byModel = new Map();
      for (const r of rows) {
        p += r.promptTokens;
        c += r.completionTokens;
        const m = byModel.get(r.model) || {
          model: r.model,
          prompt: 0,
          completion: 0,
          tokens: 0,
        };
        m.prompt += r.promptTokens;
        m.completion += r.completionTokens;
        m.tokens += r.promptTokens + r.completionTokens;
        byModel.set(r.model, m);
      }
      const split = [...byModel.values()].sort((a, b) => b.tokens - a.tokens).slice(0, 8);
      return json({
        totals: { prompt_tokens: p, completion_tokens: c, tokens: p + c },
        token_split_by_model: split,
      });
    }
    if (u.pathname === "/api/stats/by-model") {
      const byModel = new Map();
      for (const r of rows) {
        const m = byModel.get(r.model) || { model: r.model, tokens: 0 };
        m.tokens += r.promptTokens + r.completionTokens;
        byModel.set(r.model, m);
      }
      return json({ by_model: [...byModel.values()] });
    }
    if (u.pathname === "/api/stats/timeseries") {
      const bucketMinutes = Number(u.searchParams.get("bucket_minutes") || 60);
      const hours = Number(u.searchParams.get("hours") || 24);
      const bucketSec = bucketMinutes * 60;
      const since = hours > 0 ? nowSec - hours * 3600 : 0;
      const buckets = new Map();
      for (const r of rows) {
        if (r.ts <= since) continue;
        const b = Math.floor(r.ts / bucketSec) * bucketSec;
        buckets.set(b, (buckets.get(b) || 0) + r.promptTokens + r.completionTokens);
      }
      return json({
        series: [...buckets.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([ts, tokens]) => ({ ts, tokens, requests: 1, errors: 0 })),
      });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return {
    rows,
    calls,
    fetchImpl,
    setNowSec: (value) => {
      nowSec = value;
    },
  };
}

test("parseFoxServicesUrls normalises, dedupes and keeps same-host ports distinct", () => {
  const parsed = parseFoxServicesUrls(
    " http://axiom-dgx:8210/ ,http://127.0.0.1:8210,not-a-url,ftp://x,http://axiom-dgx:8210,http://axiom-dgx:9000 "
  );
  assert.deepEqual(
    parsed.map((p) => ({ url: p.url, sourceId: p.sourceId, port: p.port })),
    [
      { url: "http://axiom-dgx:8210", sourceId: "fox-services@axiom-dgx", port: 8210 },
      { url: "http://127.0.0.1:8210", sourceId: "fox-services@127.0.0.1", port: 8210 },
      { url: "http://axiom-dgx:9000", sourceId: "fox-services@axiom-dgx:9000", port: 9000 },
    ]
  );
  assert.deepEqual(parseFoxServicesUrls(""), []);
});

test("allocateProportionally always sums exactly to the total", () => {
  assert.deepEqual(allocateProportionally(10, [1, 1, 1]), [4, 3, 3]);
  assert.deepEqual(allocateProportionally(0, [5, 3]), [0, 0]);
  assert.deepEqual(allocateProportionally(7, [0, 0]), [0, 0]);
  const parts = allocateProportionally(1_000_003, [14_381_910, 11_552_731, 10_992_285, 4_245_140]);
  assert.equal(parts.reduce((a, b) => a + b, 0), 1_000_003);
  assert.ok(parts.every((n) => n >= 0));
});

test("buildExternalBackfill splits lifetime totals exactly and places buckets", () => {
  const analytics = {
    totals: { prompt_tokens: 900, completion_tokens: 300, tokens: 1200 },
    token_split_by_model: [
      { model: "top-model", prompt: 700, completion: 200, tokens: 900 },
    ],
  };
  const byModel = {
    by_model: [
      { model: "top-model", tokens: 900 },
      { model: "small-a", tokens: 200 },
      { model: "small-b", tokens: 100 },
    ],
  };
  const day = 86_400;
  const dailyPoints = [
    { ts: NOW_SEC - 2 * day, tokens: 400 },
    { ts: NOW_SEC - day, tokens: 800 },
  ];
  const hourlyPoints = [{ ts: NOW_SEC - 3600, tokens: 300 }];
  const plan = buildExternalBackfill({ analytics, byModel, dailyPoints, hourlyPoints });

  const byId = Object.fromEntries(plan.models.map((m) => [m.modelId, m]));
  assert.equal(byId["top-model"].promptTokens, 700);
  assert.equal(byId["top-model"].completionTokens, 200);
  assert.equal(byId["small-a"].promptTokens + byId["small-a"].completionTokens, 200);
  assert.equal(byId["small-b"].promptTokens + byId["small-b"].completionTokens, 100);
  assert.equal(
    plan.models.reduce((a, m) => a + m.promptTokens, 0),
    900
  );
  assert.equal(
    plan.models.reduce((a, m) => a + m.completionTokens, 0),
    300
  );

  const dayTotals = new Map();
  for (const b of plan.buckets.filter((x) => x.dayKey)) {
    dayTotals.set(b.dayKey, (dayTotals.get(b.dayKey) || 0) + b.promptTokens + b.completionTokens);
  }
  assert.deepEqual([...dayTotals.values()].sort((a, b) => a - b), [400, 800]);
  // 75% of the bucket total must be prompt (matching the global 900/1200 split within rounding).
  const totalPrompt = plan.buckets.filter((x) => x.dayKey).reduce((a, b) => a + b.promptTokens, 0);
  assert.ok(Math.abs(totalPrompt - 900) <= 3);
  const hourTotal = plan.buckets
    .filter((x) => x.hourKey)
    .reduce((a, b) => a + b.promptTokens + b.completionTokens, 0);
  assert.equal(hourTotal, 300);
});

test("rowsToCredits aggregates lifetime and UTC day/hour buckets and advances maxId", () => {
  const ts = NOW_SEC - 60;
  const credits = rowsToCredits([
    { id: 5, ts, model: "m1", prompt_tokens: 10, completion_tokens: 2 },
    { id: 6, ts: ts + 1, model: "m1", prompt_tokens: 5, completion_tokens: 1 },
    { id: 7, ts, model: "m2", prompt_tokens: 0, completion_tokens: 0 },
  ]);
  assert.equal(credits.maxId, 7);
  const m1 = credits.models.find((m) => m.modelId === "m1");
  assert.equal(m1.promptTokens, 15);
  assert.equal(m1.completionTokens, 3);
  assert.equal(credits.models.find((m) => m.modelId === "m2"), undefined);
  const bucket = credits.buckets.find((b) => b.modelId === "m1");
  assert.equal(bucket.promptTokens, 15);
  assert.equal(bucket.dayKey, "2026-10-07");
  assert.equal(bucket.hourKey, "2026-10-07T14");
});

test("FoxServicesTokenSource backfills, then ingests only rows newer than its cursor", async () => {
  const dir = tmpDir();
  const ledger = new LlmTokenLedger(path.join(dir, "totals.json"));
  const statePath = path.join(dir, "state.json");
  const fake = makeFakeFoxServices([
    { id: 10, ts: NOW_SEC - 2 * 86_400, model: "m1", promptTokens: 100, completionTokens: 20 },
    { id: 11, ts: NOW_SEC - 86_400, model: "m2", promptTokens: 300, completionTokens: 40 },
    { id: 12, ts: NOW_SEC - 3600, model: "m1", promptTokens: 50, completionTokens: 5 },
  ]);
  const source = new FoxServicesTokenSource({
    urls: "http://axiom-dgx:8210",
    statePath,
    ledger,
    fetchImpl: fake.fetchImpl,
    now: () => NOW,
  });

  assert.equal(await source.poll(), true);
  const series = () =>
    ledger.snapshot("all", NOW).series.find((s) => s.sparkId === "fox-services@axiom-dgx");
  assert.equal(series().external, true);
  assert.equal(series().label, "Fox-services (axiom-dgx:8210)");
  const m1 = series().models.find((m) => m.modelId === "m1");
  const m2 = series().models.find((m) => m.modelId === "m2");
  assert.equal(m1.promptTokens, 150);
  assert.equal(m1.completionTokens, 25);
  assert.equal(m2.promptTokens, 300);
  assert.equal(m2.completionTokens, 40);
  // Backfill placed history in its real daily buckets.
  const history = ledger.history(NOW);
  assert.deepEqual([...new Set(history.day.map((r) => r.t))], ["2026-10-05", "2026-10-06", "2026-10-07"]);
  assert.equal(series().updatedAt, NOW);

  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(state.sources["http://axiom-dgx:8210"].lastId, 12);

  // No new rows: nothing changes, no extra credits.
  const callsBefore = fake.calls.length;
  assert.equal(await source.poll(), false);
  assert.equal(fake.calls.length, callsBefore + 1); // only the limit=1 probe

  // A new request arrives.
  const todayM2 = () =>
    ledger
      .snapshot("today", NOW)
      .series.find((s) => s.sparkId === "fox-services@axiom-dgx")
      .models.find((m) => m.modelId === "m2");
  const todayBefore = todayM2().promptTokens;
  const todayBeforeCompletion = todayM2().completionTokens;
  fake.rows.push({
    id: 13,
    ts: NOW_SEC - 10,
    model: "m2",
    promptTokens: 7,
    completionTokens: 3,
  });
  assert.equal(await source.poll(), true);
  const m2After = series().models.find((m) => m.modelId === "m2");
  assert.equal(m2After.promptTokens, 307);
  assert.equal(m2After.completionTokens, 43);
  assert.equal(todayM2().promptTokens, todayBefore + 7);
  assert.equal(todayM2().completionTokens, todayBeforeCompletion + 3);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).sources["http://axiom-dgx:8210"].lastId, 13);
});

test("FoxServicesTokenSource re-backfills when the ledger lost the series but the cursor persisted", async () => {
  const dir = tmpDir();
  const statePath = path.join(dir, "state.json");
  const fake = makeFakeFoxServices([
    { id: 10, ts: NOW_SEC - 2 * 86_400, model: "m1", promptTokens: 100, completionTokens: 20 },
    { id: 11, ts: NOW_SEC - 86_400, model: "m2", promptTokens: 300, completionTokens: 40 },
    { id: 12, ts: NOW_SEC - 3600, model: "m1", promptTokens: 50, completionTokens: 5 },
  ]);
  const first = new FoxServicesTokenSource({
    urls: "http://axiom-dgx:8210",
    statePath,
    ledger: new LlmTokenLedger(path.join(dir, "totals.json")),
    fetchImpl: fake.fetchImpl,
    now: () => NOW,
  });
  await first.poll();
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).sources["http://axiom-dgx:8210"].lastId, 12);

  // The ledger file is recreated (fresh, empty) while the cursor persists:
  // the next poll must heal from the aggregates, not sit at the cursor.
  const ledger2 = new LlmTokenLedger(path.join(dir, "totals-fresh.json"));
  const second = new FoxServicesTokenSource({
    urls: "http://axiom-dgx:8210",
    statePath,
    ledger: ledger2,
    fetchImpl: fake.fetchImpl,
    now: () => NOW,
  });
  assert.equal(await second.poll(), true);
  const series = ledger2.snapshot("all", NOW).series.find((s) => s.sparkId === "fox-services@axiom-dgx");
  assert.equal(series.models.find((m) => m.modelId === "m1").promptTokens, 150);
  assert.deepEqual([...new Set(ledger2.history(NOW).day.map((r) => r.t))], ["2026-10-05", "2026-10-06", "2026-10-07"]);

  // And it does not credit twice on the following poll.
  assert.equal(await second.poll(), false);
  assert.equal(
    ledger2.snapshot("all", NOW).series.find((s) => s.sparkId === "fox-services@axiom-dgx").models.find((m) => m.modelId === "m1").promptTokens,
    150
  );
});

test("FoxServicesTokenSource re-imports after the gateway's DB is reset", async () => {
  const dir = tmpDir();
  const ledger = new LlmTokenLedger(path.join(dir, "totals.json"));
  const fake = makeFakeFoxServices([
    { id: 100, ts: NOW_SEC - 60, model: "old-model", promptTokens: 1000, completionTokens: 100 },
  ]);
  const source = new FoxServicesTokenSource({
    urls: "http://axiom-dgx:8210",
    statePath: path.join(dir, "state.json"),
    ledger,
    fetchImpl: fake.fetchImpl,
    now: () => NOW,
  });
  await source.poll();
  const get = () =>
    ledger.snapshot("all", NOW).series.find((s) => s.sparkId === "fox-services@axiom-dgx");
  assert.equal(get().models[0].modelId, "old-model");

  // Replace the dataset with a fresh DB whose ids restart low.
  fake.rows.length = 0;
  fake.rows.push({ id: 1, ts: NOW_SEC - 5, model: "new-model", promptTokens: 9, completionTokens: 1 });
  await source.poll();
  assert.deepEqual(get().models.map((m) => m.modelId), ["new-model"]);
  assert.equal(get().models[0].promptTokens, 9);
});

test("FoxServicesTokenSource swallows transport errors and throttles the log", async () => {
  const dir = tmpDir();
  const ledger = new LlmTokenLedger(path.join(dir, "totals.json"));
  const errors = [];
  let calls = 0;
  const source = new FoxServicesTokenSource({
    urls: "http://axiom-dgx:8210",
    statePath: path.join(dir, "state.json"),
    ledger,
    now: () => NOW,
    logError: (m) => errors.push(m),
    fetchImpl: async () => {
      calls++;
      throw new Error("connect ECONNREFUSED");
    },
  });
  assert.equal(await source.poll(), false);
  assert.equal(await source.poll(), false);
  assert.equal(calls, 2);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /ECONNREFUSED/);
});

test("FoxServicesTokenSource ignores a gateway with no usage yet", async () => {
  const dir = tmpDir();
  const ledger = new LlmTokenLedger(path.join(dir, "totals.json"));
  const fake = makeFakeFoxServices([]);
  const source = new FoxServicesTokenSource({
    urls: "http://127.0.0.1:8210",
    statePath: path.join(dir, "state.json"),
    ledger,
    fetchImpl: fake.fetchImpl,
    now: () => NOW,
  });
  assert.equal(await source.poll(), false);
  assert.equal(
    ledger.snapshot("all", NOW).series.find((s) => s.sparkId === "fox-services@127.0.0.1"),
    undefined
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")).sources["http://127.0.0.1:8210"].lastId, 0);
});

test("sanitizeUsageRow whitelists fields and never carries prompt/proof/IP", () => {
  const src = { sourceId: "fox-services@axiom-dgx", label: "Fox-services (axiom-dgx:8210)", host: "axiom-dgx" };
  const clean = sanitizeUsageRow({
    id: 42, ts: NOW_SEC, service: "svc", model: "m1", original_model: "fox-managed",
    prompt_tokens: 10, completion_tokens: 3, total_tokens: 13,
    duration_ms: 250.6, queue_ms: 5, status: "complete",
    prompt: "SECRET PROMPT", proof_json: JSON.stringify({ node_id: "abc123-fox-services-8210" }),
    client_ip: "192.168.1.50", prompt_sha256: "deadbeef",
    route_reason: "fox-managed -> m1 locally", requestor: "user", query_type: "chat",
    request_id: "q-1", pii_total: 2, user_agent: "opencode/1.4 (linux; x64)",
  }, src);
  assert.equal(clean.id, 42);
  assert.equal(clean.ts, NOW);
  assert.equal(clean.gateway, "fox-services@axiom-dgx");
  assert.equal(clean.servingNodeId, "abc123-fox-services-8210");
  assert.equal(clean.model, "m1");
  assert.equal(clean.originalModel, "fox-managed");
  assert.equal(clean.durationMs, 251);
  assert.equal(clean.piiTotal, 2);
  assert.equal(clean.userAgent, "opencode/1.4 (linux; x64)");
  for (const banned of ["prompt", "proof_json", "proofJson", "client_ip", "clientIp", "prompt_sha256", "promptSha256"]) {
    assert.equal(banned in clean, false, `${banned} must not survive sanitization`);
  }
  assert.equal(JSON.stringify(clean).includes("SECRET"), false);
  // Explicit node_id column wins over the proof payload.
  assert.equal(sanitizeUsageRow({ id: 1, node_id: "col-node", proof_json: "{}" }, src).servingNodeId, "col-node");
  assert.equal(sanitizeUsageRow({ id: "x" }, src), null);
  assert.equal(sanitizeUsageRow(null, src), null);
});

test("FoxServicesTokenSource retains seeded and incremental rows, filterable by gateway", async () => {
  const dir = tmpDir();
  const ledger = new LlmTokenLedger(path.join(dir, "totals.json"));
  const fake = makeFakeFoxServices([
    { id: 10, ts: NOW_SEC - 3600, model: "m1", promptTokens: 100, completionTokens: 20 },
    { id: 11, ts: NOW_SEC - 60, model: "m2", promptTokens: 300, completionTokens: 40 },
  ]);
  const source = new FoxServicesTokenSource({
    urls: "http://axiom-dgx:8210",
    statePath: path.join(dir, "state.json"),
    ledger,
    fetchImpl: fake.fetchImpl,
    now: () => NOW,
  });
  await source.poll();
  const seeded = source.recentRequests();
  assert.equal(seeded.enabled, true);
  assert.equal(seeded.gateways.length, 1);
  assert.deepEqual(seeded.requests.map((r) => r.id), [11, 10]);
  assert.equal(seeded.requests[0].gateway, "fox-services@axiom-dgx");
  assert.equal("prompt" in seeded.requests[0], false);

  fake.rows.push({ id: 12, ts: NOW_SEC - 5, model: "m1", promptTokens: 1, completionTokens: 1 });
  await source.poll();
  assert.deepEqual(source.recentRequests().requests.map((r) => r.id), [12, 11, 10]);
  assert.deepEqual(
    source.recentRequests({ gateway: "fox-services@axiom-dgx" }).requests.map((r) => r.id),
    [12, 11, 10]
  );
  assert.deepEqual(source.recentRequests({ gateway: "nope" }).requests, []);
  assert.equal(source.recentRequests({ limit: 2 }).requests.length, 2);
});

test("createFoxServicesTokenRuntime is a no-op without configured URLs", () => {
  const dir = tmpDir();
  const ledger = new LlmTokenLedger(path.join(dir, "totals.json"));
  let fetched = false;
  const runtime = createFoxServicesTokenRuntime({
    ledger,
    urls: "",
    statePath: path.join(dir, "state.json"),
    fetchImpl: async () => {
      fetched = true;
      throw new Error("should not fetch");
    },
    setIntervalFn: () => {
      throw new Error("should not schedule");
    },
  });
  assert.equal(runtime.start(), false);
  assert.equal(fetched, false);
  assert.equal(runtime.stop(), true);
});
