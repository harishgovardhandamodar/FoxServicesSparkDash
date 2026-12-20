import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { LlmTokenLedger } from "../llmtokens/LlmTokenLedger.js";
import { EventLog } from "../events/EventLog.js";
import { registerRetentionRoute } from "../retention.js";

function tmpDir(t, prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seededLedger(t) {
  const dir = tmpDir(t, "foxdash-retention-ledger-");
  const ledger = new LlmTokenLedger(path.join(dir, "tokens.json"));
  const buckets = [];
  for (let d = 1; d <= 10; d++) {
    const day = `2026-10-${String(d).padStart(2, "0")}`;
    buckets.push({ dayKey: day, hourKey: `${day}T00`, modelId: "m1", promptTokens: 100, completionTokens: 10 });
  }
  ledger.creditExternal("spark-a", 8888, {
    label: "Spark A",
    models: [{ modelId: "m1", promptTokens: 1000, completionTokens: 100 }],
    buckets,
    now: Date.UTC(2026, 9, 10, 12),
  });
  return ledger;
}

test("ledger retention preview counts buckets without mutating", (t) => {
  const ledger = seededLedger(t);
  assert.deepEqual(ledger.retention(), { days: 35, hours: 72 });

  const preview = ledger.retentionPreview({ days: 7, hours: 24 });
  assert.equal(preview.days, 7);
  assert.equal(preview.dailyKept, 7);
  assert.equal(preview.dailyRemoved, 3);
  assert.equal(preview.hourlyKept, 10);
  assert.equal(preview.hourlyRemoved, 0);

  // Preview is pure: all 10 daily buckets still there.
  assert.equal(ledger.history(Date.UTC(2026, 9, 10)).day.length, 10);
});

test("ledger setRetention prunes immediately and clamps to bounds", (t) => {
  const ledger = seededLedger(t);
  assert.deepEqual(ledger.setRetention({ days: 7, hours: 24 }), { days: 7, hours: 24 });
  const history = ledger.history(Date.UTC(2026, 9, 10));
  assert.equal(history.retention.days, 7);
  assert.deepEqual(
    history.day.map((r) => r.t),
    ["2026-10-04", "2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08", "2026-10-09", "2026-10-10"]
  );

  assert.deepEqual(ledger.setRetention({ days: 1, hours: 9999 }), { days: 7, hours: 240 });
});

test("EventLog retention preview and setMax trim the oldest events", () => {
  const log = new EventLog({ file: null, max: 2000 });
  for (let i = 0; i < 150; i++) log.record({ type: "test.event", message: `event ${i}` });

  assert.deepEqual(log.retentionPreview(100), { max: 100, current: 150, removed: 50 });
  assert.equal(log.retentionPreview(2000).removed, 0);

  assert.equal(log.setMax(100), 100);
  assert.equal(log.retentionPreview(100).current, 100);
  assert.equal(log.list({ limit: 100 }).length, 100);
  assert.equal(log.list({ limit: 1 })[0].message, "event 149");

  // Below the floor: clamped to the minimum, never below.
  assert.equal(log.setMax(5), 100);
});

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("POST /api/retention/preview reports token and event pruning", async (t) => {
  const ledger = seededLedger(t);
  const log = new EventLog({ file: null, max: 2000 });
  for (let i = 0; i < 130; i++) log.record({ type: "test.event", message: `e${i}` });

  const app = express();
  app.use(express.json());
  registerRetentionRoute(app, { ledger, eventLog: log });
  const port = await freePort();
  const server = app.listen(port, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");

  const res = await fetch(`http://127.0.0.1:${port}/api/retention/preview`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tokenRetentionDays: 7, tokenRetentionHours: 24, eventsRetentionCount: 100 }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.tokens.dailyRemoved, 3);
  assert.equal(body.events.removed, 30);
  assert.deepEqual(body.current, { tokenRetentionDays: 35, tokenRetentionHours: 72, eventsRetentionCount: 2000 });
  // Preview did not apply anything.
  assert.equal(ledger.retention().days, 35);
  assert.equal(log.retentionMax(), 2000);
});
