import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import test from "node:test";
import express from "express";
import { createAuditMiddleware } from "../audit.js";
import { createAuthMiddleware, resetAuthRateLimits } from "../auth.js";

const ENV_KEYS = ["FOXDASH_TOKEN", "FOXDASH_READONLY_TOKEN", "BIND_HOST", "FOXDASH_ALLOW_OPEN_REMOTE"];

function withEnv(env, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) {
    if (env[k] == null) delete process.env[k];
    else process.env[k] = env[k];
  }
  resetAuthRateLimits();
  try {
    return fn();
  } finally {
    resetAuthRateLimits();
    for (const k of ENV_KEYS) {
      if (saved[k] == null) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("audit middleware records mutations with role, status and spark context", async (t) => {
  const records = [];
  const app = express();
  app.use(express.json());
  app.use(createAuditMiddleware({ record: (e) => records.push(e) }));
  withEnv({ FOXDASH_TOKEN: "admin-secret", FOXDASH_READONLY_TOKEN: "viewer-secret", BIND_HOST: "0.0.0.0" }, () => {
    app.use(createAuthMiddleware());
  });
  app.post("/api/settings", (_req, res) => res.json({ ok: true }));
  app.delete("/api/sparks/spark-1", (_req, res) => res.json({ removed: 1 }));
  app.get("/api/sparks", (_req, res) => res.json({ sparks: [] }));

  const port = await freePort();
  const server = app.listen(port, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const base = `http://127.0.0.1:${port}`;
  const admin = { Authorization: "Bearer admin-secret", "content-type": "application/json" };

  // Env must be set while requests run: apply it directly for the fetch phase
  // (withEnv's finally would restore before the awaited fetches settle).
  const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.FOXDASH_TOKEN = "admin-secret";
  process.env.FOXDASH_READONLY_TOKEN = "viewer-secret";
  process.env.BIND_HOST = "0.0.0.0";
  delete process.env.FOXDASH_ALLOW_OPEN_REMOTE;
  resetAuthRateLimits();
  try {
    assert.equal((await fetch(`${base}/api/settings`, { method: "POST", headers: admin, body: "{}" })).status, 200);
    assert.equal((await fetch(`${base}/api/sparks/spark-1`, { method: "DELETE", headers: admin })).status, 200);
    assert.equal((await fetch(`${base}/api/sparks`, { headers: admin })).status, 200);
    assert.equal(
      (await fetch(`${base}/api/settings`, { method: "POST", headers: { Authorization: "Bearer viewer-secret", "content-type": "application/json" }, body: "{}" })).status,
      403
    );
    assert.equal((await fetch(`${base}/api/settings`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
  } finally {
    resetAuthRateLimits();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] == null) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
  // Let finish handlers run.
  await new Promise((r) => setTimeout(r, 50));

  const settings = records.find((r) => r.data?.path === "/api/settings" && r.data.status === 200);
  assert.ok(settings, JSON.stringify(records));
  assert.equal(settings.type, "api.mutation");
  assert.equal(settings.severity, "info");
  assert.match(settings.message, /^POST \/api\/settings \(admin\) → 200$/);
  assert.deepEqual(settings.data, { method: "POST", path: "/api/settings", status: 200, role: "admin", sparkId: null });

  const deletion = records.find((r) => r.data?.method === "DELETE");
  assert.ok(deletion, JSON.stringify(records));
  assert.equal(deletion.data.sparkId, "spark-1");
  assert.equal(deletion.sparkId, "spark-1");

  // Reads are not audited; refused mutations are (warn, with their role).
  assert.ok(!records.some((r) => r.data?.method === "GET"));
  const refused = records.find((r) => r.data?.status === 403);
  assert.ok(refused, JSON.stringify(records));
  assert.equal(refused.severity, "warn");
  assert.equal(refused.data.role, "readonly");
  const unauthenticated = records.find((r) => r.data?.status === 401);
  assert.ok(unauthenticated, JSON.stringify(records));
  assert.equal(unauthenticated.data.role, null);
  assert.match(unauthenticated.message, /unauthenticated/);
});

test("audit middleware never records bodies, queries or tokens", async (t) => {
  const records = [];
  const app = express();
  app.use(express.json());
  app.use(createAuditMiddleware({ record: (e) => records.push(e) }));
  app.post("/api/sparks", (_req, res) => res.status(201).json({ ok: true }));
  const port = await freePort();
  const server = app.listen(port, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");

  await fetch(`http://127.0.0.1:${port}/api/sparks?token=supersecret`, {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: "Bearer supersecret" },
    body: JSON.stringify({ name: "x", password: "hunter2" }),
  });
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(records.length, 1);
  const text = JSON.stringify(records[0]);
  assert.ok(!text.includes("supersecret"), text);
  assert.ok(!text.includes("hunter2"), text);
  assert.equal(records[0].data.path, "/api/sparks");
});
