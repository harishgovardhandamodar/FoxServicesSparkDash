import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { registerPreferencesRoute, sanitizePreferences } from "../preferences.js";

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function listen(t, filePath) {
  const app = express();
  app.use(express.json());
  registerPreferencesRoute(app, { filePath });
  const port = await freePort();
  const server = app.listen(port, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  return `http://127.0.0.1:${port}`;
}

const put = (base, body) =>
  fetch(`${base}/api/preferences`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("sanitizePreferences keeps known keys with bounded values only", () => {
  assert.deepEqual(
    sanitizePreferences({
      theme: "dark",
      themeSchedule: true,
      sidebarHidden: "yes",
      costModels: ["a", 42, "b".repeat(200), "c"],
      rangeTokens: "7d",
      unknownKey: "drop me",
      hourCycle: "x".repeat(100),
    }),
    { theme: "dark", themeSchedule: true, costModels: ["a", "c"], rangeTokens: "7d" }
  );
  assert.equal(sanitizePreferences("nope"), null);
  assert.equal(sanitizePreferences([1, 2]), null);
});

test("preferences round-trip, merge, refuse stale writes and persist to disk", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "foxdash-prefs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, "browser-prefs.json");
  const base = await listen(t, filePath);

  assert.deepEqual(await (await fetch(`${base}/api/preferences`)).json(), { prefs: null, updatedAt: 0 });

  const first = await put(base, { prefs: { theme: "oled", sidebarHidden: true }, updatedAt: 1000 });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { prefs: { theme: "oled", sidebarHidden: true }, updatedAt: 1000 });

  // A second device merges its keys without clobbering the first's.
  const second = await put(base, { prefs: { hourCycle: "h12", theme: "light" }, updatedAt: 2000 });
  assert.deepEqual((await second.json()).prefs, { theme: "light", sidebarHidden: true, hourCycle: "h12" });

  // Stale writes are refused with the current state attached.
  const stale = await put(base, { prefs: { theme: "dark" }, updatedAt: 1500 });
  assert.equal(stale.status, 409);
  const staleBody = await stale.json();
  assert.equal(staleBody.prefs.theme, "light");
  assert.equal(staleBody.updatedAt, 2000);

  assert.equal((await put(base, { prefs: "nope", updatedAt: 3000 })).status, 400);

  // A fresh registration over the same file loads the persisted state.
  const base2 = await listen(t, filePath);
  const loaded = await (await fetch(`${base2}/api/preferences`)).json();
  assert.equal(loaded.updatedAt, 2000);
  assert.equal(loaded.prefs.hourCycle, "h12");
});
