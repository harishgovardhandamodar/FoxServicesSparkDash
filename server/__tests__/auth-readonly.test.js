import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import {
  SESSION_COOKIE,
  authenticate,
  authStatus,
  authorizeUpgrade,
  createAuthMiddleware,
  resetAuthRateLimits,
  sessionCookie,
  tokenRole,
  verifyToken,
} from "../auth.js";
import { isolatedConfigEnv } from "./isolatedEnv.js";

const ENV_KEYS = [
  "FOXDASH_TOKEN",
  "DASHBOARD_TOKEN",
  "FOXDASH_READONLY_TOKEN",
  "BIND_HOST",
  "FOXDASH_ALLOW_OPEN_REMOTE",
  "FOXDASH_ALLOWED_HOSTS",
];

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

function req({ bearer, cookie, method = "GET", path = "/api/sparks", url } = {}) {
  return {
    ip: "10.9.0.1",
    method,
    path,
    url,
    query: {},
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(cookie ? { cookie } : {}),
    },
  };
}

function attempt(request) {
  const result = { status: 0, body: null, passed: false };
  const res = {
    setHeader() {},
    status(code) {
      result.status = code;
      return this;
    },
    json(body) {
      result.body = body;
      return this;
    },
  };
  createAuthMiddleware()(request, res, () => {
    result.passed = true;
  });
  return result;
}

const ADMIN = { FOXDASH_TOKEN: "admin-secret", FOXDASH_READONLY_TOKEN: "viewer-secret", BIND_HOST: "0.0.0.0" };

test("token roles: admin wins, readonly second, anything else rejected", () => {
  withEnv(ADMIN, () => {
    assert.equal(tokenRole("admin-secret"), "admin");
    assert.equal(tokenRole("viewer-secret"), "readonly");
    assert.equal(tokenRole("wrong"), null);
    assert.equal(tokenRole(""), null);
    assert.equal(verifyToken("viewer-secret"), true);
    assert.equal(verifyToken("wrong"), false);
  });
});

test("readonly token is ignored without an admin token", () => {
  withEnv({ FOXDASH_READONLY_TOKEN: "viewer-secret", BIND_HOST: "127.0.0.1" }, () => {
    // Local trust stays open; a lone readonly token must not lock mutations out.
    assert.equal(authenticate(req()).role, "admin");
    assert.equal(authStatus(req()).role, "admin");
  });
});

test("bearer and cookie credentials carry their role", () => {
  withEnv(ADMIN, () => {
    assert.deepEqual(authStatus(req({ bearer: "viewer-secret" })), {
      tokenRequired: true,
      authenticated: true,
      role: "readonly",
    });

    const readonlyCookie = sessionCookie(req(), "viewer-secret").split(";")[0];
    const auth = authenticate(req({ cookie: readonlyCookie }));
    assert.equal(auth.ok, true);
    assert.equal(auth.role, "readonly");
    assert.match(readonlyCookie, new RegExp(`^${SESSION_COOKIE}=`));

    const adminCookie = sessionCookie(req(), "admin-secret").split(";")[0];
    assert.equal(authenticate(req({ cookie: adminCookie })).role, "admin");
  });
});

test("readonly passes reads and the socket but mutations get 403", () => {
  withEnv(ADMIN, () => {
    assert.equal(attempt(req({ bearer: "viewer-secret" })).passed, true);
    assert.equal(authorizeUpgrade({ url: "/ws?token=viewer-secret", headers: {} }), true);

    const blocked = attempt(req({ bearer: "viewer-secret", method: "POST", path: "/api/sparks" }));
    assert.equal(blocked.passed, false);
    assert.equal(blocked.status, 403);
    assert.match(blocked.body.error, /read-only/i);

    assert.equal(attempt(req({ bearer: "admin-secret", method: "POST", path: "/api/sparks" })).passed, true);
    assert.equal(attempt(req({ method: "POST", path: "/api/sparks" })).passed, false);
  });
});

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("server logs a readonly token in as read-only and refuses its mutations", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "foxdash-auth-readonly-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const env = isolatedConfigEnv(tmp);
  await writeFile(env.SPARKS_JSON_PATH, "{\"sparks\":[]}\n");
  const port = await freePort();
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: path.resolve(import.meta.dirname, "../.."),
    env: {
      ...process.env,
      ...env,
      BIND_HOST: "0.0.0.0",
      PORT: String(port),
      FOXDASH_TOKEN: "admin-secret",
      FOXDASH_READONLY_TOKEN: "viewer-secret",
      FOXDASH_ALLOW_OPEN_REMOTE: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGTERM");
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  let ready = false;
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw new Error(output);
    if (output.includes("server listening")) {
      ready = true;
      break;
    }
    await delay(20);
  }
  assert.ok(ready, output);
  const base = `http://127.0.0.1:${port}`;

  // Exchange the readonly token for a cookie session; the role comes back.
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: "viewer-secret" }),
  });
  assert.equal(login.status, 200);
  assert.deepEqual(await login.json(), { tokenRequired: true, authenticated: true, session: true, role: "readonly" });
  const cookie = login.headers.get("set-cookie").split(";")[0];

  const status = await (await fetch(`${base}/api/auth/status`, { headers: { Cookie: cookie } })).json();
  assert.equal(status.role, "readonly");

  // Reads work with the readonly cookie and with the raw bearer token.
  assert.equal((await fetch(`${base}/api/sparks`, { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await fetch(`${base}/api/sparks`, { headers: { Authorization: "Bearer viewer-secret" } })).status, 200);

  // Mutations are refused for readonly in both forms, allowed for admin.
  const mutation = (headers) => fetch(`${base}/api/data-sources/litellm/clear`, { method: "POST", headers });
  assert.equal((await mutation({ Cookie: cookie })).status, 403);
  assert.equal((await mutation({ Authorization: "Bearer viewer-secret" })).status, 403);
  assert.equal((await mutation({ Authorization: "Bearer admin-secret" })).status, 200);
});
