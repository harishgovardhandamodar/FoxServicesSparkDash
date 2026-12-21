import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { LlmTokenLedger } from "../llmtokens/LlmTokenLedger.js";
import { registerLlmTokenTotalsRoute } from "../llmtokens/LlmTokenRuntime.js";

const NOW = Date.UTC(2026, 9, 10, 12, 0);

function seededLedger(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "foxdash-token-chart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = new LlmTokenLedger(path.join(dir, "tokens.json"));
  ledger.creditExternal("spark-a", 8888, {
    label: "Spark A",
    models: [{ modelId: "model-1", promptTokens: 1000, completionTokens: 100 }],
    buckets: [
      { dayKey: "2026-10-09", hourKey: "2026-10-09T10", modelId: "model-1", promptTokens: 300, completionTokens: 30, cachedTokens: 100, cacheReported: true },
      { dayKey: "2026-10-10", hourKey: "2026-10-10T11", modelId: "model-1", promptTokens: 700, completionTokens: 70, cachedTokens: 200, cacheReported: true },
      // Outside the 7d window ending 2026-10-10.
      { dayKey: "2026-09-01", hourKey: "2026-09-01T10", modelId: "model-1", promptTokens: 9999, completionTokens: 999 },
    ],
    now: NOW,
  });
  ledger.creditExternal("fox-services@gw", 8123, {
    label: "Fox-services (gw:8123)",
    models: [{ modelId: "model-2", promptTokens: 500, completionTokens: 50 }],
    buckets: [{ dayKey: "2026-10-10", hourKey: "2026-10-10T09", modelId: "model-2", promptTokens: 500, completionTokens: 50 }],
    now: NOW,
  });
  return ledger;
}

test("chartData type grouping splits buckets and respects the window", (t) => {
  const ledger = seededLedger(t);
  const out = ledger.chartData({ range: "7d", groupBy: "type", nowMs: NOW });
  assert.equal(out.unit, "day");
  assert.deepEqual(
    out.buckets.map((b) => b.key),
    ["2026-10-04", "2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08", "2026-10-09", "2026-10-10"]
  );
  const last = out.buckets.at(-1);
  assert.equal(last.values.generated, 120); // 70 + 50
  assert.equal(last.values.cached, 200);
  assert.equal(last.values.computed, 500); // model-1: 700 prompt - 200 cached; model-2 prompt is unreported
  assert.equal(last.values.unreported, 500);
  assert.equal(last.total, 120 + 200 + 500 + 500);
  const seriesTotals = Object.fromEntries(out.series.map((s) => [s.id, s.total]));
  assert.equal(seriesTotals.generated, 150);
});

test("chartData model grouping folds the tail into __other and spark grouping labels series", (t) => {
  const ledger = seededLedger(t);
  for (let i = 3; i <= 7; i++) {
    ledger.creditExternal("spark-a", 8888, {
      models: [{ modelId: `model-${i}`, promptTokens: 10 * i, completionTokens: 0 }],
      buckets: [{ dayKey: "2026-10-10", hourKey: "2026-10-10T08", modelId: `model-${i}`, promptTokens: 10 * i, completionTokens: 0 }],
      now: NOW,
    });
  }
  const byModel = ledger.chartData({ range: "7d", groupBy: "model", nowMs: NOW });
  assert.equal(byModel.series.length, 6); // top 5 + Other
  assert.equal(byModel.series.at(-1).id, "__other");
  assert.equal(byModel.series[0].id, "model-1");

  const bySpark = ledger.chartData({ range: "7d", groupBy: "spark", nowMs: NOW });
  const fox = bySpark.series.find((s) => s.id === "fox-services@gw");
  assert.equal(fox.label, "Fox-services (gw:8123)");
  assert.equal(fox.total, 550);
});

function seedOpenCode(ledger) {
  ledger.creditExternal("opencode-usage", 0, {
    label: "OpenCode usage (usage.csv)",
    models: [{ modelId: "oc-model", promptTokens: 1200, completionTokens: 110, cachedTokens: 400, cacheReported: true }],
    buckets: [
      { dayKey: "2026-10-10", hourKey: "2026-10-10T09", modelId: "oc-model", promptTokens: 1000, completionTokens: 100, cachedTokens: 400, cacheReported: true },
      // An OpenCode-only day inside the window: excluded "all" charts must drop it.
      { dayKey: "2026-10-08", hourKey: "2026-10-08T09", modelId: "oc-model", promptTokens: 200, completionTokens: 10, cachedTokens: 0, cacheReported: true },
    ],
    now: NOW,
  });
}

test("chartData excludes the opencode-usage series when includeOpenCode is false", (t) => {
  const ledger = seededLedger(t);
  seedOpenCode(ledger);

  const included = ledger.chartData({ range: "7d", groupBy: "type", nowMs: NOW });
  assert.equal(included.includeOpenCode, true);
  const includedLast = included.buckets.at(-1);
  assert.equal(includedLast.values.generated, 220); // 70 + 50 + 100
  assert.equal(includedLast.values.cached, 600); // 200 + 400
  assert.equal(includedLast.total, 2420); // seeded 1320 + OpenCode 1100

  const excluded = ledger.chartData({ range: "7d", groupBy: "type", nowMs: NOW, includeOpenCode: false });
  assert.equal(excluded.includeOpenCode, false);
  const excludedLast = excluded.buckets.at(-1);
  assert.equal(excludedLast.values.generated, 120);
  assert.equal(excludedLast.values.cached, 200);
  assert.equal(excludedLast.values.computed, 500);
  assert.equal(excludedLast.values.unreported, 500);
  assert.equal(excludedLast.total, 1320);

  // Model/spark grouping drops the series entirely; other external sources stay.
  const byModel = ledger.chartData({ range: "7d", groupBy: "model", nowMs: NOW, includeOpenCode: false });
  assert.ok(!byModel.series.some((s) => s.id === "oc-model"));
  const bySpark = ledger.chartData({ range: "7d", groupBy: "spark", nowMs: NOW, includeOpenCode: false });
  assert.ok(!bySpark.series.some((s) => s.id === "opencode-usage"));
  assert.ok(bySpark.series.some((s) => s.id === "fox-services@gw"));

  const allIncluded = ledger.chartData({ range: "all", groupBy: "type", nowMs: NOW });
  assert.ok(allIncluded.buckets.some((b) => b.key === "2026-10-08"));
  const allExcluded = ledger.chartData({ range: "all", groupBy: "type", nowMs: NOW, includeOpenCode: false });
  assert.ok(!allExcluded.buckets.some((b) => b.key === "2026-10-08"));
});

test("chartData custom range returns the inclusive window; all-time uses present keys", (t) => {
  const ledger = seededLedger(t);
  const custom = ledger.chartData({ range: "custom", groupBy: "type", startKey: "2026-10-09", endKey: "2026-10-10", nowMs: NOW });
  assert.deepEqual(custom.buckets.map((b) => b.key), ["2026-10-09", "2026-10-10"]);
  const all = ledger.chartData({ range: "all", groupBy: "type", nowMs: NOW });
  assert.deepEqual(all.buckets.map((b) => b.key), ["2026-09-01", "2026-10-09", "2026-10-10"]);
});

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("GET /api/llm-token-totals/chart serves the aggregation", async (t) => {
  const ledger = seededLedger(t);
  seedOpenCode(ledger);
  const app = express();
  registerLlmTokenTotalsRoute(app, ledger, { now: () => NOW });
  const port = await freePort();
  const server = app.listen(port, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");

  const res = await fetch(`http://127.0.0.1:${port}/api/llm-token-totals/chart?range=7d&groupBy=model`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.groupBy, "model");
  assert.equal(body.buckets.length, 7);
  assert.ok(body.series.some((s) => s.id === "model-1"));

  const bad = await (await fetch(`http://127.0.0.1:${port}/api/llm-token-totals/chart?range=7d&groupBy=bogus`)).json();
  assert.equal(bad.groupBy, "type");

  const withOc = await (await fetch(`http://127.0.0.1:${port}/api/llm-token-totals/chart?range=7d&groupBy=model&includeOpenCode=1`)).json();
  assert.equal(withOc.includeOpenCode, true);
  assert.ok(withOc.series.some((s) => s.id === "oc-model"));

  const withoutOc = await (await fetch(`http://127.0.0.1:${port}/api/llm-token-totals/chart?range=7d&groupBy=model&includeOpenCode=0`)).json();
  assert.equal(withoutOc.includeOpenCode, false);
  assert.ok(!withoutOc.series.some((s) => s.id === "oc-model"));
  assert.ok(withoutOc.series.some((s) => s.id === "model-1"));
});
