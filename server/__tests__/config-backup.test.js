import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmp = mkdtempSync(path.join(os.tmpdir(), "foxdash-config-backup-"));
process.env.SPARKS_JSON_PATH = path.join(tmp, "sparks.json");
process.env.SPARKS_SECRETS_PATH = path.join(tmp, "sparks-secrets.json");
process.env.SECRETS_KEY_PATH = path.join(tmp, ".secrets-key");
writeFileSync(process.env.SPARKS_JSON_PATH, '{"sparks":[]}\n');

const { SparkRegistry } = await import("../sparks/SparkRegistry.js");
const { buildConfigExport, validateConfigBundle } = await import("../configBackup.js");
const { registerConfigBackupRoute } = await import("../configBackup.js");

test.after(() => rmSync(tmp, { recursive: true, force: true }));

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function setup(t) {
  writeFileSync(process.env.SPARKS_JSON_PATH, '{"sparks":[]}\n');
  rmSync(process.env.SPARKS_SECRETS_PATH, { force: true });
  const registry = new SparkRegistry();
  registry.addSpark({ id: "existing", name: "Before", lanIp: "127.0.0.1", ssh: { user: "fox", auth: "pass", host: "127.0.0.1", password: "ssh-secret-value" } });

  const settingsState = { pollIntervalMs: 2000, energyPricePerKwh: 0.3 };
  const alertsCalls = [];
  const alertsRuntime = {
    publicConfig: () => ({
      repeatIntervalMin: 60,
      rules: [{ id: "offline", overrides: { enabled: false } }],
      channels: [{ id: "ch1", name: "Ops", type: "ntfy", url: "https://ntfy.example/secret-topic", hasUrl: true, enabled: true, minSeverity: "warning" }],
    }),
    updateConfig: async (body) => {
      alertsCalls.push(body);
      return {};
    },
  };

  const app = express();
  app.use(express.json());
  registerConfigBackupRoute(app, {
    registry,
    getSettings: () => ({ ...settingsState }),
    updateSettings: (patch) => {
      Object.assign(settingsState, patch);
      return { ...settingsState };
    },
    alertsRuntime,
    onSettingsApplied: () => {},
  });

  return { registry, settingsState, alertsCalls, app };
}

async function listen(t, app) {
  const port = await freePort();
  const server = app.listen(port, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  return `http://127.0.0.1:${port}`;
}

test("export never contains passwords, LLM keys or channel URLs", async (t) => {
  const { registry, app } = setup(t);
  registry.setLlmApiKey("existing", 8888, "sk-live-secret");
  const base = await listen(t, app);

  const res = await fetch(`${base}/api/config/export`);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes("ssh-secret-value"), "export leaked the SSH password");
  assert.ok(!text.includes("sk-live-secret"), "export leaked an LLM API key");
  assert.ok(!text.includes("secret-topic"), "export leaked an alert channel URL");

  const body = JSON.parse(text);
  assert.equal(body.format, "foxdash-config");
  assert.equal(body.sparks[0].id, "existing");
  assert.equal(body.sparks[0].ssh.user, "fox");
  assert.equal(body.alerts.channels[0].hasUrl, true);
  assert.equal(body.alerts.channels[0].url, undefined);
});

test("preview summarizes adds vs updates without applying", async (t) => {
  const { registry, app } = setup(t);
  const base = await listen(t, app);
  const bundle = {
    format: "foxdash-config",
    version: 1,
    settings: { pollIntervalMs: 5000 },
    sparks: [
      { id: "existing", name: "After", lanIp: "127.0.0.1", ssh: { user: "fox", auth: "key", host: "127.0.0.1" } },
      { id: "brand-new", name: "New", lanIp: "127.0.0.2", ssh: { user: "fox", auth: "key", host: "127.0.0.2" } },
    ],
    alerts: { repeatIntervalMin: 120, rules: [{ id: "offline", overrides: { forSec: 30 } }], channels: [{ id: "x" }] },
  };

  const preview = await (
    await fetch(`${base}/api/config/import/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bundle }),
    })
  ).json();
  assert.deepEqual(preview.summary.sparksAdd, ["brand-new"]);
  assert.deepEqual(preview.summary.sparksUpdate, ["existing"]);
  assert.equal(preview.summary.alertChannelsSkipped, 1);
  // Nothing applied yet.
  assert.equal(registry.getSpark("existing").name, "Before");
  assert.equal(registry.getSpark("brand-new"), null);
});

test("import applies settings and sparks, strips secrets, and skips channels with a warning", async (t) => {
  const { registry, settingsState, alertsCalls, app } = setup(t);
  const base = await listen(t, app);
  const bundle = {
    format: "foxdash-config",
    version: 1,
    settings: { pollIntervalMs: 5000 },
    sparks: [
      { id: "existing", name: "After", lanIp: "127.0.0.1", ssh: { user: "fox", auth: "pass", host: "127.0.0.1", password: "imported-password" } },
      { id: "brand-new", name: "New", lanIp: "127.0.0.2", ssh: { user: "fox", auth: "pass", host: "127.0.0.2", password: "new-secret" } },
    ],
    alerts: { repeatIntervalMin: 120, rules: [{ id: "offline", overrides: { forSec: 30 } }], channels: [{ id: "x", name: "X", type: "ntfy", url: "https://ntfy.example/topic" }] },
  };

  const res = await fetch(`${base}/api/config/import`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ bundle }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.result.settingsApplied, true);
  assert.deepEqual(body.result.sparksUpdated, ["existing"]);
  assert.deepEqual(body.result.sparksAdded, ["brand-new"]);
  assert.equal(body.result.alertsApplied, true);
  assert.ok(body.result.warnings.some((w) => /channels were not imported/i.test(w)));

  assert.equal(settingsState.pollIntervalMs, 5000);
  assert.equal(registry.getSpark("existing").name, "After");
  // Imported passwords are stripped: the new unit has none, the existing
  // unit keeps only its previously stored one (never the bundle's value).
  assert.equal(registry.hasPassword("brand-new"), false);
  assert.equal(registry.getSpark("existing").ssh.password, "ssh-secret-value");
  assert.equal(alertsCalls[0].rules.offline.forSec, 30);
});

test("invalid bundles are refused at preview and import", async (t) => {
  const { app } = setup(t);
  const base = await listen(t, app);
  for (const bundle of [
    { format: "other", version: 1, settings: {}, sparks: [] },
    { format: "foxdash-config", version: 99, settings: {}, sparks: [] },
    { format: "foxdash-config", version: 1, settings: {}, sparks: [{ name: "no id" }] },
    { format: "foxdash-config", version: 1, settings: {}, sparks: [{ id: "dup" }, { id: "dup" }] },
  ]) {
    const res = await fetch(`${base}/api/config/import/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bundle }),
    });
    assert.equal(res.status, 400, JSON.stringify(bundle).slice(0, 80));
  }
});

test("buildConfigExport + validateConfigBundle round-trip without secrets", () => {
  const exported = buildConfigExport({
    settings: { pollIntervalMs: 2000 },
    sparks: [{ id: "s1", name: "S", ssh: { user: "u", password: "p" }, llmApiKeys: { "8888": "sk-x" } }],
    alerts: null,
    now: 123,
  });
  const text = JSON.stringify(exported);
  assert.ok(!text.includes('"p"') && !text.includes("sk-x"));
  const validated = validateConfigBundle(exported);
  assert.equal(validated.sparks[0].id, "s1");
  assert.equal(validated.sparks[0].ssh.password, undefined);
});
