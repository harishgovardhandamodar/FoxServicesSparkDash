import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import zlib from "node:zlib";
import express from "express";
import {
  compressionMiddleware,
  conditionalJsonMiddleware,
  IMMUTABLE_CACHE_CONTROL,
  isCompressibleType,
  REVALIDATE_CACHE_CONTROL,
  selectEncoding,
  staticCacheControl,
  staticCacheOptions,
  weakEtagForJson,
} from "../httpCaching.js";
import { isolatedConfigEnv } from "./isolatedEnv.js";

function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        })
      );
    });
    req.on("error", reject);
    req.end();
  });
}

async function listen(app) {
  const server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("selectEncoding honours explicit encodings, q-values and wildcards", () => {
  assert.equal(selectEncoding(""), null);
  assert.equal(selectEncoding(undefined), null);
  assert.equal(selectEncoding("gzip, deflate, br"), "br");
  assert.equal(selectEncoding("gzip, br;q=0.5"), "gzip");
  assert.equal(selectEncoding("br;q=0, gzip;q=0.8, deflate;q=0.9"), "deflate");
  assert.equal(selectEncoding("br;q=0, gzip;q=0"), null);
  assert.equal(selectEncoding("*"), "gzip");
  assert.equal(selectEncoding("identity"), null);
  assert.equal(selectEncoding("gzip;q=bogus"), null);
});

test("isCompressibleType covers text-like payloads and skips SSE and binaries", () => {
  assert.equal(isCompressibleType("application/json; charset=utf-8"), true);
  assert.equal(isCompressibleType("text/html"), true);
  assert.equal(isCompressibleType("image/svg+xml"), true);
  assert.equal(isCompressibleType("text/event-stream"), false);
  assert.equal(isCompressibleType("image/png"), false);
  assert.equal(isCompressibleType("application/octet-stream"), false);
  assert.equal(isCompressibleType(undefined), false);
});

test("compression negotiates brotli/gzip/deflate and leaves small or binary responses alone", async (t) => {
  const payload = { data: "x".repeat(4096), n: 1 };
  const app = express();
  app.use(compressionMiddleware());
  app.get("/api/big", (_req, res) => res.json(payload));
  app.get("/api/small", (_req, res) => res.json({ ok: true }));
  app.get("/api/binary", (_req, res) => res.type("application/octet-stream").send(Buffer.alloc(4096, 1)));
  app.get("/metrics", (_req, res) => res.type("text/plain").send("measurement ".repeat(400)));
  const { base, close } = await listen(app);
  t.after(close);

  const gzipRes = await httpGet(`${base}/api/big`, { "Accept-Encoding": "gzip" });
  assert.equal(gzipRes.status, 200);
  assert.equal(gzipRes.headers["content-encoding"], "gzip");
  assert.match(String(gzipRes.headers.vary), /Accept-Encoding/i);
  assert.equal(Number(gzipRes.headers["content-length"]), gzipRes.body.length);
  assert.deepEqual(JSON.parse(zlib.gunzipSync(gzipRes.body).toString()), payload);

  const brRes = await httpGet(`${base}/api/big`, { "Accept-Encoding": "br;q=0.9, gzip;q=0.2" });
  assert.equal(brRes.headers["content-encoding"], "br");
  assert.deepEqual(JSON.parse(zlib.brotliDecompressSync(brRes.body).toString()), payload);

  const deflateRes = await httpGet(`${base}/api/big`, { "Accept-Encoding": "gzip;q=0, deflate;q=0.5" });
  assert.equal(deflateRes.headers["content-encoding"], "deflate");
  assert.deepEqual(JSON.parse(zlib.inflateSync(deflateRes.body).toString()), payload);

  const plainRes = await httpGet(`${base}/api/big`);
  assert.equal(plainRes.headers["content-encoding"], undefined);
  assert.deepEqual(JSON.parse(plainRes.body.toString()), payload);

  const smallRes = await httpGet(`${base}/api/small`, { "Accept-Encoding": "gzip" });
  assert.equal(smallRes.headers["content-encoding"], undefined);
  assert.deepEqual(JSON.parse(smallRes.body.toString()), { ok: true });

  const binaryRes = await httpGet(`${base}/api/binary`, { "Accept-Encoding": "gzip" });
  assert.equal(binaryRes.headers["content-encoding"], undefined);
  assert.equal(binaryRes.body.length, 4096);

  const metricsRes = await httpGet(`${base}/metrics`, { "Accept-Encoding": "gzip" });
  assert.equal(metricsRes.headers["content-encoding"], "gzip");
  assert.equal(zlib.gunzipSync(metricsRes.body).toString(), "measurement ".repeat(400));
});

test("conditional JSON middleware emits a weak ETag and answers matching requests with 304", async (t) => {
  let revision = 0;
  const app = express();
  app.use(conditionalJsonMiddleware({ paths: [/^\/api\/history$/, /^\/api\/no-store$/] }));
  app.get("/api/history", (_req, res) => res.json({ revision, items: Array.from({ length: 200 }, (_, i) => i) }));
  app.get("/api/plain", (_req, res) => res.json({ ok: true }));
  app.get("/api/no-store", (_req, res) => res.set("Cache-Control", "no-store").json({ ok: true, items: Array.from({ length: 200 }, (_, i) => i) }));
  const { base, close } = await listen(app);
  t.after(close);

  const first = await httpGet(`${base}/api/history`);
  assert.equal(first.status, 200);
  const etag = String(first.headers.etag);
  assert.match(etag, /^W\/".+"$/);
  assert.equal(etag, weakEtagForJson({ revision: 0, items: Array.from({ length: 200 }, (_, i) => i) }));
  assert.equal(first.headers["cache-control"], "private, no-cache");

  const notModified = await httpGet(`${base}/api/history`, { "If-None-Match": etag });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.body.length, 0);
  assert.equal(notModified.headers.etag, etag);

  revision = 1;
  const changed = await httpGet(`${base}/api/history`, { "If-None-Match": etag });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.etag, etag);
  assert.equal(JSON.parse(changed.body.toString()).revision, 1);

  const plain = await httpGet(`${base}/api/plain`);
  assert.equal(plain.headers["cache-control"], undefined);

  revision = 2;
  const noStore = await httpGet(`${base}/api/no-store`);
  assert.equal(noStore.headers["cache-control"], "no-store");
});

test("static cache headers mark hashed assets immutable and the shell revalidating", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "foxdash-static-cache-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  await mkdir(path.join(tmp, "assets"));
  await writeFile(path.join(tmp, "index.html"), "<!doctype html><title>Fox-Dash</title>");
  await writeFile(path.join(tmp, "sw.js"), "self.addEventListener('install', () => {});");
  await writeFile(path.join(tmp, "manifest.webmanifest"), "{}");
  await writeFile(path.join(tmp, "assets", "index-abc123XY.js"), "console.log('hashed');");

  assert.equal(staticCacheControl(path.join(tmp, "assets", "index-abc123XY.js"), tmp), IMMUTABLE_CACHE_CONTROL);
  assert.equal(staticCacheControl(path.join(tmp, "index.html"), tmp), REVALIDATE_CACHE_CONTROL);
  assert.equal(staticCacheControl(path.join(tmp, "sw.js"), tmp), REVALIDATE_CACHE_CONTROL);

  const app = express();
  app.use(express.static(tmp, staticCacheOptions(tmp)));
  const { base, close } = await listen(app);
  t.after(close);

  const asset = await httpGet(`${base}/assets/index-abc123XY.js`);
  assert.equal(asset.status, 200);
  assert.equal(asset.headers["cache-control"], IMMUTABLE_CACHE_CONTROL);

  const revalidated = await httpGet(`${base}/assets/index-abc123XY.js`, { "If-None-Match": String(asset.headers.etag) });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.body.length, 0);

  const index = await httpGet(`${base}/index.html`);
  assert.equal(index.headers["cache-control"], REVALIDATE_CACHE_CONTROL);
  const sw = await httpGet(`${base}/sw.js`);
  assert.equal(sw.headers["cache-control"], REVALIDATE_CACHE_CONTROL);
  const manifest = await httpGet(`${base}/manifest.webmanifest`);
  assert.equal(manifest.headers["cache-control"], REVALIDATE_CACHE_CONTROL);
});

test("server compresses history JSON and answers conditional requests with 304", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "foxdash-http-caching-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const now = Date.now();
  const count = 500;
  const tArr = Array.from({ length: count }, (_, i) => now - (count - i) * 1000);
  const uArr = Array.from({ length: count }, (_, i) => i % 100);
  const cArr = Array.from({ length: count }, (_, i) => 30 + (i % 20));
  const pArr = Array.from({ length: count }, (_, i) => i % 10);
  const env = isolatedConfigEnv(tmp);
  await writeFile(
    env.GPU_HISTORY_JSON_PATH,
    JSON.stringify({ version: 1, sparks: { seeded: { t: tArr, u: uArr, c: cArr, p: pArr } } })
  );
  const port = await freePort();
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: path.resolve(import.meta.dirname, "../.."),
    env: {
      ...process.env,
      ...env,
      BIND_HOST: "127.0.0.1",
      PORT: String(port),
      FOXDASH_TOKEN: "",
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
  for (let attempt = 0; attempt < 150; attempt++) {
    if (child.exitCode !== null) throw new Error(output);
    if (output.includes("server listening")) {
      ready = true;
      break;
    }
    await delay(20);
  }
  assert.ok(ready, output);

  const base = `http://127.0.0.1:${port}`;
  const created = await fetch(`${base}/api/sparks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "seeded",
      name: "seeded",
      lanIp: "127.0.0.1",
      isLocal: true,
      ssh: { host: "127.0.0.1", user: "spark", auth: "key" },
    }),
  });
  assert.equal(created.status, 200);

  const historyRes = await httpGet(`${base}/api/sparks/seeded/gpu-history?windowMs=${8 * 3600_000}`, {
    "Accept-Encoding": "gzip",
  });
  assert.equal(historyRes.status, 200);
  assert.equal(historyRes.headers["content-encoding"], "gzip");
  assert.match(String(historyRes.headers.vary), /Accept-Encoding/i);
  assert.equal(historyRes.headers["cache-control"], "private, no-cache");
  const etag = String(historyRes.headers.etag);
  assert.match(etag, /^W\/".+"$/);
  const body = JSON.parse(zlib.gunzipSync(historyRes.body).toString());
  assert.equal(body.t.length, count);
  assert.equal(body.c[0], cArr[0]);

  const notModified = await httpGet(`${base}/api/sparks/seeded/gpu-history?windowMs=${8 * 3600_000}`, {
    "Accept-Encoding": "gzip",
    "If-None-Match": etag,
  });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.body.length, 0);
  assert.equal(notModified.headers.etag, etag);
});
