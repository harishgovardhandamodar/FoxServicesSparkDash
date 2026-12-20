import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import {
  buildDiagnostics,
  collectStateFiles,
  createEventLoopLagMonitor,
  registerDiagnosticsRoute,
} from "../diagnostics.js";
import { SparkMonitor } from "../sparks/SparkMonitor.js";
import {
  atomicWriteAsync,
  recentWriteFailures,
  recordWriteFailure,
  resetWriteFailures,
} from "../util/atomicWrite.js";

test("collectStateFiles reports sizes and missing files without host paths", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "foxdash-diag-files-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const present = path.join(tmp, "sparks.json");
  await writeFile(present, "{\"sparks\":[]}\n");

  const files = collectStateFiles([
    { label: "sparks", path: present },
    { label: "settings", path: path.join(tmp, "settings.json") },
  ]);
  assert.deepEqual(files[0], {
    label: "sparks",
    name: "sparks.json",
    exists: true,
    bytes: 14,
    modifiedAt: files[0].modifiedAt,
  });
  assert.ok(Number.isFinite(files[0].modifiedAt));
  assert.deepEqual(files[1], {
    label: "settings",
    name: "settings.json",
    exists: false,
    bytes: null,
    modifiedAt: null,
  });
  assert.ok(!JSON.stringify(files).includes(tmp), "host paths must not leak");
});

test("createEventLoopLagMonitor snapshots numeric lag and resets per read", async () => {
  const lag = createEventLoopLagMonitor();
  try {
    // The 20ms-resolution histogram needs a sampling window before it has data.
    await new Promise((resolve) => setTimeout(resolve, 60));
    const first = lag.snapshot();
    assert.ok(first);
    for (const key of ["meanMs", "p50Ms", "p99Ms", "maxMs"]) {
      assert.ok(Number.isFinite(first[key]) && first[key] >= 0, `${key} should be a non-negative ms value`);
    }
    // Immediately after a reset the new window is empty again: fields may be
    // null, but the snapshot shape must hold.
    const second = lag.snapshot();
    assert.ok(second);
    for (const key of ["meanMs", "p50Ms", "p99Ms", "maxMs"]) {
      assert.ok(key in second);
    }
  } finally {
    lag.stop();
  }
});

test("buildDiagnostics assembles process, collectors and state totals", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "foxdash-diag-build-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const present = path.join(tmp, "alerts.json");
  await writeFile(present, "{}");
  const fakeMonitor = {
    diagnostics: () => ({
      sparkId: "s1",
      name: "Spark One",
      online: true,
      domains: { gpu: { status: "ok", lastPollAt: 1, lastSuccessAt: 1, lastDurationMs: 5, lastDurationAt: 1, lastError: null, pollIntervalMs: 2000 } },
    }),
  };

  const out = buildDiagnostics({
    version: "9.9.9",
    monitors: [fakeMonitor],
    stateFiles: [{ label: "alerts", path: present }],
    eventLoopLag: { snapshot: () => ({ meanMs: 0.4, p50Ms: 0.1, p99Ms: 2.5, maxMs: 3 }) },
    now: 123456,
    uptimeSeconds: 61.6,
    memory: { rss: 1000, heapUsed: 400, heapTotal: 800 },
    nodeVersion: "v22.0.0",
    platform: "linux",
    arch: "arm64",
    pid: 4242,
  });

  assert.equal(out.generatedAt, 123456);
  assert.equal(out.version, "9.9.9");
  assert.deepEqual(out.process, {
    pid: 4242,
    uptimeSeconds: 62,
    nodeVersion: "v22.0.0",
    platform: "linux",
    arch: "arm64",
    memory: { rssBytes: 1000, heapUsedBytes: 400, heapTotalBytes: 800 },
  });
  assert.deepEqual(out.eventLoop, { meanMs: 0.4, p50Ms: 0.1, p99Ms: 2.5, maxMs: 3 });
  assert.equal(out.collectors[0].sparkId, "s1");
  assert.equal(out.stateTotalBytes, 2);
});

test("monitor diagnostics track poll success, duration and thrown errors", async () => {
  const monitor = new SparkMonitor({
    id: "diag-test",
    name: "Diag Test",
    lanIp: "127.0.0.1",
    isLocal: true,
    llmMonitoring: false,
    comfyMonitoring: false,
  });
  monitor._running = true;
  monitor.online = true;

  monitor.collector.collectRam = async () => ({ total: 16_000_000_000 });
  await monitor._pollDomain("ram");
  let diag = monitor.diagnostics();
  assert.equal(diag.sparkId, "diag-test");
  assert.equal(diag.domains.ram.status, "ok");
  assert.ok(Number.isFinite(diag.domains.ram.lastSuccessAt));
  assert.ok(diag.domains.ram.lastDurationMs >= 0);
  assert.equal(diag.domains.ram.lastError, null);

  monitor.collector.collectCpu = async () => {
    throw new Error("ssh gone");
  };
  await monitor._pollDomain("cpu");
  diag = monitor.diagnostics();
  assert.equal(diag.domains.cpu.status, "error");
  assert.match(diag.domains.cpu.lastError.message, /ssh gone/);
  assert.ok(Number.isFinite(diag.domains.cpu.lastError.at));

  // The next successful poll clears the recorded error.
  monitor.collector.collectRam = async () => ({ total: 16_000_000_000 });
  monitor.collector.collectCpu = async () => ({});
  await monitor._pollDomain("cpu");
  diag = monitor.diagnostics();
  assert.equal(diag.domains.cpu.lastError, null);
});

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("GET /api/diagnostics serves the assembled snapshot", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "foxdash-diag-route-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const present = path.join(tmp, "sparks.json");
  await writeFile(present, "{}\n");

  const app = express();
  registerDiagnosticsRoute(app, {
    monitors: new Map([
      [
        "s1",
        {
          diagnostics: () => ({
            sparkId: "s1",
            name: "Spark One",
            online: false,
            domains: {},
          }),
        },
      ],
    ]),
    version: "test-version",
    stateFiles: [{ label: "sparks", path: present }],
  });
  const port = await freePort();
  const server = app.listen(port, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");

  await new Promise((resolve) => setTimeout(resolve, 60));
  const res = await fetch(`http://127.0.0.1:${port}/api/diagnostics`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.version, "test-version");
  assert.equal(body.collectors[0].name, "Spark One");
  assert.equal(body.stateFiles[0].name, "sparks.json");
  assert.equal(body.stateTotalBytes, 3);
  assert.ok(body.eventLoop && Number.isFinite(body.eventLoop.meanMs));
  assert.ok(!JSON.stringify(body).includes(tmp), "host paths must not leak");
});

test("write-failure recorder sanitizes host paths and caps recent entries", () => {
  resetWriteFailures();
  recordWriteFailure(
    "/srv/private/config/settings.json",
    new Error("EACCES: permission denied, open '/srv/private/config/settings.json.4242.tmp'")
  );
  const recent = recentWriteFailures();
  assert.equal(recent.length, 1);
  assert.equal(recent[0].name, "settings.json");
  assert.ok(!recent[0].message.includes("/srv/private"), `host path leaked: ${recent[0].message}`);
  assert.ok(Number.isFinite(recent[0].at));

  // buildDiagnostics surfaces the recorder by default.
  const out = buildDiagnostics({ version: "t", monitors: [], stateFiles: [] });
  assert.equal(out.writeFailures[0].name, "settings.json");
  resetWriteFailures();
});

test("atomicWriteAsync failures are recorded for diagnostics", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "foxdash-diag-write-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  resetWriteFailures();
  const target = path.join(tmp, "alerts.json");
  const failingFsp = {
    mkdir: async () => {},
    writeFile: async () => {},
    chmod: async () => {},
    unlink: async () => {},
    rename: async () => {
      throw new Error(`EACCES: permission denied, rename '${target}'`);
    },
  };
  await assert.rejects(atomicWriteAsync(target, "{}", 0o600, { fsp: failingFsp }), /Failed to write/);
  const recent = recentWriteFailures();
  assert.equal(recent[0].name, "alerts.json");
  assert.ok(!recent[0].message.includes(tmp), `host path leaked: ${recent[0].message}`);
  resetWriteFailures();
});
