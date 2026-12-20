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
  authRateLimited,
  authStatus,
  authenticate,
  authorizeUpgrade,
  clearAuthFailures,
  clearSessionCookie,
  createAuthMiddleware,
  recordAuthFailure,
  resetAuthRateLimits,
  sessionCookie,
} from "../auth.js";
import { isolatedConfigEnv } from "./isolatedEnv.js";

const ENV_KEYS = ["FOXDASH_TOKEN", "DASHBOARD_TOKEN", "FOXDASH_READONLY_TOKEN", "BIND_HOST", "FOXDASH_ALLOW_OPEN_REMOTE", "FOXDASH_ALLOWED_HOSTS"];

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

function cookieValue(setCookie) {
  const match = new RegExp(`^${SESSION_COOKIE}=([^;]+)`).exec(setCookie);
  return match ? match[1] : "";
}

function req({ bearer, cookie, ip = "10.0.0.1", method = "GET", path = "/api/sparks", url, headers = {} } = {}) {
  return {
    ip,
    method,
    path,
    url,
    query: {},
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
  };
}

function attempt(request) {
  const result = { status: 0, headers: {}, body: null, passed: false };
  const res = {
    setHeader(name, value) {
      result.headers[name.toLowerCase()] = value;
    },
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

test("session cookie is HttpOnly, SameSite=Strict and Secure only on https", () => {
  withEnv({ FOXDASH_TOKEN: "s3cret", BIND_HOST: "0.0.0.0" }, () => {
    const plain = sessionCookie(req());
    assert.match(plain, new RegExp(`^${SESSION_COOKIE}=[A-Za-z0-9_-]+;`));
    assert.match(plain, /; Path=\//);
    assert.match(plain, /; HttpOnly/);
    assert.match(plain, /; SameSite=Strict/);
    assert.match(plain, /; Max-Age=\d+/);
    assert.doesNotMatch(plain, /; Secure/);

    assert.match(sessionCookie({ headers: { "x-forwarded-proto": "https" } }), /; Secure/);
    assert.match(sessionCookie({ secure: true, headers: {} }), /; Secure/);

    const cleared = clearSessionCookie(req());
    assert.match(cleared, new RegExp(`^${SESSION_COOKIE}=;`));
    assert.match(cleared, /; HttpOnly/);
    assert.match(cleared, /; Max-Age=0/);
    // The cookie never contains the raw token.
    assert.doesNotMatch(plain, /s3cret/);
  });
});

test("cookie session authenticates REST and WebSocket requests, and a token change invalidates it", () => {
  withEnv({ FOXDASH_TOKEN: "s3cret", BIND_HOST: "0.0.0.0" }, () => {
    const value = cookieValue(sessionCookie(req()));
    const cookie = `${SESSION_COOKIE}=${value}`;

    assert.equal(authenticate(req({ cookie })).mode, "cookie");
    assert.deepEqual(authStatus(req({ cookie })), { tokenRequired: true, authenticated: true, role: "admin" });
    assert.equal(attempt(req({ cookie })).passed, true);
    assert.equal(authorizeUpgrade({ url: "/ws", headers: { cookie } }), true);

    // Bad/foreign cookie is rejected.
    assert.equal(authenticate(req({ cookie: `${SESSION_COOKIE}=wrong` })).ok, false);
    assert.equal(attempt(req({ cookie: `${SESSION_COOKIE}=wrong` })).status, 401);

    // Rotating FOXDASH_TOKEN invalidates every issued cookie.
    process.env.FOXDASH_TOKEN = "rotated";
    assert.equal(authenticate(req({ cookie })).ok, false);
    assert.equal(attempt(req({ cookie })).passed, false);
    // Bearer tokens still work for API clients.
    assert.equal(attempt(req({ bearer: "rotated" })).passed, true);
  });
});

test("failed credential guesses are rate limited per client while missing tokens stay 401", () => {
  withEnv({ FOXDASH_TOKEN: "s3cret", BIND_HOST: "0.0.0.0" }, () => {
    // Repeated unauthenticated requests without guessing are not treated as failures.
    for (let i = 0; i < 15; i++) {
      const missing = attempt(req());
      assert.equal(missing.status, 401);
    }
    assert.equal(authRateLimited(req()).limited, false);

    for (let i = 0; i < 10; i++) {
      const wrong = attempt(req({ bearer: "wrong" }));
      assert.equal(wrong.status, 401, `attempt ${i + 1} should still be 401`);
    }
    const blocked = attempt(req({ bearer: "wrong" }));
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers["retry-after"], String(attempt(req({ bearer: "wrong" })).headers["retry-after"]));
    assert.ok(Number(blocked.headers["retry-after"]) >= 1);
    assert.match(blocked.body.error, /Too many failed/i);

    // Another client is unaffected; a valid credential clears its own failures.
    assert.equal(attempt(req({ bearer: "s3cret", ip: "10.0.0.2" })).passed, true);
    assert.equal(attempt(req({ bearer: "s3cret" })).passed, true);
    assert.equal(authRateLimited(req()).limited, false);

    clearAuthFailures(req());
    assert.equal(recordAuthFailure(req()), 1);
  });
});

test("WebSocket upgrades also reject rate-limited credential guessing", () => {
  withEnv({ FOXDASH_TOKEN: "s3cret", BIND_HOST: "0.0.0.0" }, () => {
    const raw = { url: "/ws?token=wrong", headers: {}, ip: "10.0.0.5" };
    for (let i = 0; i < 10; i++) assert.equal(authorizeUpgrade(raw), false);
    assert.equal(authRateLimited(raw).limited, true);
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

test("server exposes token exchange, HttpOnly cookie auth, logout and login rate limiting", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "foxdash-auth-session-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const env = isolatedConfigEnv(tmp);
  await writeFile(env.SPARKS_JSON_PATH, '{"sparks":[]}\n');
  const token = "synthetic-session-token";
  const port = await freePort();
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: path.resolve(import.meta.dirname, "../.."),
    env: {
      ...process.env,
      ...env,
      BIND_HOST: "0.0.0.0",
      PORT: String(port),
      FOXDASH_TOKEN: token,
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
  for (let attemptNo = 0; attemptNo < 150; attemptNo++) {
    if (child.exitCode !== null) throw new Error(output);
    if (output.includes("server listening")) {
      ready = true;
      break;
    }
    await delay(20);
  }
  assert.ok(ready, output);
  const base = `http://127.0.0.1:${port}`;

  // Remote bind requires credentials for API reads too.
  assert.equal((await fetch(`${base}/api/sparks`)).status, 401);
  assert.equal((await fetch(`${base}/api/sparks`, { headers: { Authorization: `Bearer ${token}` } })).status, 200);

  // Wrong token is refused.
  const badLogin = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: "wrong" }),
  });
  assert.equal(badLogin.status, 401);

  // Right token is exchanged for an HttpOnly SameSite=Strict cookie.
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  assert.equal(login.status, 200);
  assert.deepEqual(await login.json(), { tokenRequired: true, authenticated: true, session: true, role: "admin" });
  const setCookie = login.headers.get("set-cookie");
  assert.ok(setCookie, "login must set a cookie");
  assert.match(setCookie, /\bHttpOnly\b/);
  assert.match(setCookie, /\bSameSite=Strict\b/);
  assert.match(setCookie, /\bPath=\//);
  const pair = setCookie.split(";")[0];
  const cookieHeader = { Cookie: pair };

  const status = await (await fetch(`${base}/api/auth/status`, { headers: cookieHeader })).json();
  assert.deepEqual(status, { tokenRequired: true, authenticated: true, role: "admin" });
  const api = await fetch(`${base}/api/sparks`, { headers: cookieHeader });
  assert.equal(api.status, 200);
  assert.deepEqual(await api.json(), { sparks: [] });

  // Logout sends a clearing cookie.
  const logout = await fetch(`${base}/api/auth/logout`, { method: "POST", headers: cookieHeader });
  assert.equal(logout.status, 200);
  const cleared = logout.headers.get("set-cookie");
  assert.match(cleared, /foxdash_session=;/);
  assert.match(cleared, /Max-Age=0/);

  // Repeated wrong logins trip the per-client limiter with Retry-After.
  for (let i = 0; i < 10; i++) {
    const res = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "wrong" }),
    });
    assert.equal(res.status, 401, `failed login ${i + 1}`);
  }
  const limited = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  assert.match((await limited.json()).error, /Too many failed/i);
});
