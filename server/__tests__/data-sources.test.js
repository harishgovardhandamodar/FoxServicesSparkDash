import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { FoxServicesTokenSource } from "../llmtokens/FoxServicesTokens.js";
import { OpenCodeUsageTokenSource } from "../llmtokens/OpenCodeUsageTokens.js";
import { createModelPricesHandler } from "../prices/ModelPrices.js";
import { buildDataSourceStatus, registerDataSourcesRoute } from "../dataSources.js";

const HEADER =
  "day,user_type,user_id,user_name,provider,model,requests,input_tokens,output_tokens,cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens,cost_micro_cents,cost_usd";
const CSV = `${HEADER}\n2026-12-18,member,acc_1,u,opencode-go,gpt-6-luna,1,724,15,100,50,25,1,0.1\n`;

function tmpDir(t, prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeLedger() {
  return {
    credits: [],
    resets: [],
    creditExternal(...args) {
      this.credits.push(args);
      return true;
    },
    reset({ sparkId }) {
      this.resets.push(sparkId);
      return 1;
    },
  };
}

test("Fox-services source tracks cursor, poll outcome and clears cleanly", async (t) => {
  const dir = tmpDir(t, "foxdash-ds-fox-");
  const statePath = path.join(dir, "fox-services-tokens.json");
  const url = "http://gw.local:8123";
  writeFileSync(statePath, JSON.stringify({ sources: { [url]: { sourceId: "fox-services@gw.local", port: 8123, lastId: 41 } } }));
  let clock = 1_000_000;
  let fail = false;
  const source = new FoxServicesTokenSource({
    urls: url,
    statePath,
    ledger: fakeLedger(),
    now: () => clock,
    fetchImpl: async () => {
      if (fail) throw new Error("connect refused");
      return { ok: true, status: 200, json: async () => ({ usage: [{ id: 41 }] }) };
    },
    logError: () => {},
  });

  await source.poll();
  let [entry] = source.status();
  assert.equal(entry.cursor, 41);
  assert.equal(entry.lastSuccessAt, 1_000_000);
  assert.equal(entry.lastPollAt, 1_000_000);
  assert.equal(entry.lastError, null);

  fail = true;
  clock = 2_000_000;
  await source.poll();
  [entry] = source.status();
  assert.match(entry.lastError.message, /connect refused/);
  assert.equal(entry.lastError.at, 2_000_000);
  assert.equal(entry.lastSuccessAt, 1_000_000);

  source.clear();
  [entry] = source.status();
  assert.equal(entry.cursor, null);
  assert.equal(entry.lastError, null);
  assert.deepEqual(source.ledger.resets, ["fox-services@gw.local"]);
});

test("OpenCode source tracks imports and clears the snapshot hash", async (t) => {
  const dir = tmpDir(t, "foxdash-ds-oc-");
  const csvPath = path.join(dir, "opencode-usage.csv");
  writeFileSync(csvPath, CSV);
  let clock = 5_000_000;
  const ledger = fakeLedger();
  const source = new OpenCodeUsageTokenSource({
    csvPath,
    statePath: path.join(dir, "opencode-usage-tokens.json"),
    ledger,
    now: () => clock,
    logError: () => {},
  });

  assert.equal(source.status().configured, true);
  assert.equal(source.status().fileName, "opencode-usage.csv");
  assert.equal(await source.poll(), true);
  let st = source.status();
  assert.equal(st.lastImportAt, 5_000_000);
  assert.equal(st.lastSuccessAt, 5_000_000);
  assert.ok(st.hashPrefix && st.hashPrefix.length === 12);

  // Unchanged CSV: successful poll, no new import.
  clock = 6_000_000;
  assert.equal(await source.poll(), false);
  st = source.status();
  assert.equal(st.lastImportAt, 5_000_000);
  assert.equal(st.lastSuccessAt, 6_000_000);

  source.clear();
  st = source.status();
  assert.equal(st.hashPrefix, null);
  assert.equal(st.lastImportAt, null);
  assert.ok(ledger.resets.includes("opencode-usage"));
});

test("model price handler reports status, records failures and clears its cache", async (t) => {
  const dir = tmpDir(t, "foxdash-ds-prices-");
  const cachePath = path.join(dir, "model-prices.json");
  let clock = 7_000_000;
  let fail = false;
  const handler = createModelPricesHandler({
    enabled: true,
    cachePath,
    ttlMs: 1000,
    retryMs: 0,
    now: () => clock,
    fetchJson: async () => {
      if (fail) throw new Error("github unreachable");
      return { "gpt-test": { mode: "chat", input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 } };
    },
    log: { warn: () => {} },
  });
  const res = () => ({ statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });

  await handler({ method: "GET" }, res());
  let st = handler.status();
  assert.equal(st.refreshEnabled, true);
  assert.equal(st.models, 1);
  assert.equal(st.fetchedAt, 7_000_000);
  assert.equal(st.stale, false);
  assert.equal(st.lastError, null);

  clock += 5000;
  assert.equal(handler.status().stale, true);

  fail = true;
  clock += 5000;
  await handler({ method: "POST" }, res());
  st = handler.status();
  assert.match(st.lastError.message, /github unreachable/);

  const cleared = handler.clearCache();
  assert.equal(cleared.removed, true);
  st = handler.status();
  assert.equal(st.models, 0);
  assert.equal(st.fetchedAt, null);
});

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("data-sources route serves status and dispatches sync/clear per source", async (t) => {
  const calls = [];
  const foxServices = {
    status: () => [
      { sourceId: "fox-services@gw.local", label: "Fox-services (gw.local:8123)", port: 8123, cursor: 41, lastPollAt: 1, lastSuccessAt: 1, lastError: null },
    ],
    poll: async () => { calls.push("fox:poll"); },
    clear: () => { calls.push("fox:clear"); },
  };
  const openCode = {
    status: () => ({ configured: true, fileName: "usage.csv", hashPrefix: "abc123abc123", lastPollAt: 2, lastSuccessAt: 2, lastImportAt: 2, lastError: null }),
    poll: async () => { calls.push("oc:poll"); },
    clear: () => { calls.push("oc:clear"); },
  };
  let pricesEnabled = true;
  const modelPrices = Object.assign(
    async (req, res) => {
      calls.push("prices:post");
      res.status(200).json({ models: [], stale: false });
    },
    {
      status: () => ({ refreshEnabled: pricesEnabled, source: "fixture", fetchedAt: 3, stale: false, models: 2, lastError: null }),
      clearCache: () => { calls.push("prices:clear"); return { removed: true }; },
    }
  );

  const app = express();
  registerDataSourcesRoute(app, { foxServices, openCode, modelPrices });
  const port = await freePort();
  const server = app.listen(port, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const base = `http://127.0.0.1:${port}`;

  const status = await (await fetch(`${base}/api/data-sources`)).json();
  assert.equal(status.retention.tokenHistoryDays, 35);
  assert.equal(status.retention.tokenHistoryHours, 72);
  assert.deepEqual(status.retention.metricsTiers, [
    { stepMinutes: 1, retentionHours: 48 },
    { stepMinutes: 15, retentionHours: 720 },
  ]);
  assert.deepEqual(status.sources.map((s) => s.id), ["fox-services", "opencode", "litellm"]);
  assert.equal(status.sources[0].entries[0].cursor, 41);
  assert.equal(status.sources[1].entries[0].hashPrefix, "abc123abc123");
  assert.equal(status.sources[2].entries[0].models, 2);

  for (const [id, push] of [["fox-services", "fox:poll"], ["opencode", "oc:poll"], ["litellm", "prices:post"]]) {
    const res = await fetch(`${base}/api/data-sources/${id}/sync`, { method: "POST" });
    assert.equal(res.status, 200, id);
    assert.ok(calls.includes(push), `${id} sync should dispatch ${push}`);
  }
  for (const [id, push] of [["fox-services", "fox:clear"], ["opencode", "oc:clear"], ["litellm", "prices:clear"]]) {
    const res = await fetch(`${base}/api/data-sources/${id}/clear`, { method: "POST" });
    assert.equal(res.status, 200, id);
    assert.ok(calls.includes(push), `${id} clear should dispatch ${push}`);
  }

  assert.equal((await fetch(`${base}/api/data-sources/bogus/sync`, { method: "POST" })).status, 404);
  assert.equal((await fetch(`${base}/api/data-sources/bogus/clear`, { method: "POST" })).status, 404);

  pricesEnabled = false;
  const disabled = await fetch(`${base}/api/data-sources/litellm/sync`, { method: "POST" });
  assert.equal(disabled.status, 409);
  assert.match((await disabled.json()).error, /MODEL_PRICES_FETCH/);
});

test("buildDataSourceStatus tolerates unconfigured sources", () => {
  const out = buildDataSourceStatus({ now: 42 });
  assert.equal(out.generatedAt, 42);
  assert.deepEqual(out.sources.map((s) => s.configured), [false, false, false]);
  assert.deepEqual(out.sources.map((s) => s.entries.length), [0, 0, 0]);
});
