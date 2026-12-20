import crypto from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

const gzip = promisify(zlib.gzip);
const deflate = promisify(zlib.deflate);
const brotliCompress = promisify(zlib.brotliCompress);

/** Responses smaller than this stay identity-encoded: the envelope costs more than it saves. */
export const COMPRESSION_THRESHOLD_BYTES = 1024;

/** Long-lived cache policy for Vite's content-hashed build output under /assets/. */
export const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
/** Revalidate every time: index.html, the service worker and the manifest must pick up new builds. */
export const REVALIDATE_CACHE_CONTROL = "no-cache";
/** History API responses are per-user JSON: private caches may keep them, but must revalidate. */
export const PRIVATE_HISTORY_CACHE_CONTROL = "private, no-cache";

/**
 * Pick a supported response encoding from an Accept-Encoding header, honouring q-values.
 * Brotli is only chosen when named explicitly; gzip and deflate also accept `*`.
 */
export function selectEncoding(header) {
  if (typeof header !== "string" || !header.trim()) return null;
  const weights = new Map();
  for (const part of header.split(",")) {
    const [rawName, ...params] = part.trim().split(";");
    const name = rawName.trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const trimmed = param.trim();
      const match = /^q=(.*)$/i.exec(trimmed);
      if (!match) continue;
      const parsed = Number(match[1]);
      q = match[1] === "" || !Number.isFinite(parsed) ? 0 : Math.min(1, Math.max(0, parsed));
    }
    weights.set(name, Number.isFinite(q) ? Math.min(1, Math.max(0, q)) : 0);
  }
  const wildcard = weights.get("*") ?? 0;
  const weightFor = (name, allowWildcard) => (weights.has(name) ? weights.get(name) : allowWildcard ? wildcard : 0);
  const candidates = [
    ["br", weightFor("br", false)],
    ["gzip", weightFor("gzip", true)],
    ["deflate", weightFor("deflate", true)],
  ];
  let best = null;
  for (const [name, q] of candidates) {
    if (q > 0 && (!best || q > best.q)) best = { name, q };
  }
  return best?.name ?? null;
}

/** Whether a Content-Type is worth compressing (text, JSON, JS, XML, SVG; never SSE or images). */
export function isCompressibleType(contentType) {
  if (typeof contentType !== "string") return false;
  const mime = contentType.split(";")[0].trim().toLowerCase();
  if (mime === "text/event-stream") return false;
  if (mime.startsWith("text/")) return true;
  if (mime === "image/svg+xml") return true;
  return (
    mime === "application/json" ||
    mime === "application/manifest+json" ||
    mime === "application/javascript" ||
    mime === "application/xml" ||
    mime === "application/wasm"
  );
}

function appendVary(res, token) {
  const current = res.getHeader("Vary");
  const values = (Array.isArray(current) ? current.join(",") : String(current ?? ""))
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (values.some((value) => value.toLowerCase() === token.toLowerCase())) return;
  res.setHeader("Vary", [...values, token].join(", "));
}

async function encodeBody(encoding, body) {
  switch (encoding) {
    case "br":
      return brotliCompress(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
    case "gzip":
      return gzip(body, { level: 6 });
    case "deflate":
      return deflate(body, { level: 6 });
    default:
      throw new Error(`unsupported encoding: ${encoding}`);
  }
}

function toBuffer(chunk, encoding) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  if (typeof chunk === "string") return Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8");
  return Buffer.from(String(chunk ?? ""));
}

/**
 * Response compression without an added dependency: buffers compressible responses (JSON,
 * text, HTML, JS, CSS, SVG) and encodes them with brotli, gzip or deflate as negotiated.
 * Non-compressible responses stream through unchanged.
 */
export function compressionMiddleware({ threshold = COMPRESSION_THRESHOLD_BYTES } = {}) {
  return function compressResponses(req, res, next) {
    // Vary is set for every response this middleware could transform, even when the
    // request itself did not ask for compression, so shared caches keep variants apart.
    appendVary(res, "Accept-Encoding");
    if (req.method === "HEAD" || req.method === "OPTIONS") return next();
    const encoding = selectEncoding(req.headers?.["accept-encoding"]);
    if (!encoding) return next();

    const originalWrite = res.write.bind(res);
    const originalEnd = res.end.bind(res);
    let mode = "undecided"; // "undecided" | "buffer" | "passthrough"
    const chunks = [];
    let bufferedBytes = 0;
    let ended = false;

    const shouldCompress = () => {
      if (res.statusCode < 200 || res.statusCode === 204 || res.statusCode === 205 || res.statusCode === 304 || res.statusCode === 206) {
        return false;
      }
      if (res.getHeader("Content-Encoding")) return false;
      if (!isCompressibleType(res.getHeader("Content-Type"))) return false;
      const declared = Number(res.getHeader("Content-Length"));
      return !(Number.isFinite(declared) && declared > 0 && declared < threshold);
    };

    const flushBuffered = (finalChunk, finalEncoding, callback) => {
      if (finalChunk !== undefined && finalChunk !== null && typeof finalChunk !== "function") {
        const extra = toBuffer(finalChunk, finalEncoding);
        chunks.push(extra);
        bufferedBytes += extra.length;
      }
      const body = Buffer.concat(chunks, bufferedBytes);
      const finishUncompressed = () => {
        if (!res.headersSent) {
          res.setHeader("Content-Length", body.length);
        }
        if (callback) originalEnd(body, callback);
        else originalEnd(body);
      };
      if (!shouldCompress() || body.length < threshold) {
        finishUncompressed();
        return;
      }
      encodeBody(encoding, body)
        .then((compressed) => {
          res.removeHeader("Content-Length");
          res.setHeader("Content-Encoding", encoding);
          res.setHeader("Content-Length", compressed.length);
          if (callback) originalEnd(compressed, callback);
          else originalEnd(compressed);
        })
        .catch(() => finishUncompressed());
    };

    res.write = function write(chunk, writeEncoding, callback) {
      const cb = typeof writeEncoding === "function" ? writeEncoding : callback;
      if (ended) return false;
      if (mode === "undecided") mode = shouldCompress() ? "buffer" : "passthrough";
      if (mode === "passthrough") {
        return typeof writeEncoding === "function" ? originalWrite(chunk, writeEncoding) : originalWrite(chunk, writeEncoding, callback);
      }
      if (chunk !== undefined && chunk !== null) {
        const buffer = toBuffer(chunk, writeEncoding);
        chunks.push(buffer);
        bufferedBytes += buffer.length;
      }
      if (typeof cb === "function") process.nextTick(cb);
      return true;
    };

    res.end = function end(chunk, endEncoding, callback) {
      if (ended) return res;
      if (typeof chunk === "function") {
        callback = chunk;
        chunk = undefined;
        endEncoding = undefined;
      }
      const cb = typeof endEncoding === "function" ? endEncoding : callback;
      if (typeof endEncoding === "function") endEncoding = undefined;
      ended = true;
      if (mode === "passthrough") {
        if (chunk === undefined || chunk === null) {
          if (cb) return originalEnd(cb);
          return originalEnd();
        }
        return originalEnd(chunk, endEncoding, cb);
      }
      if (mode === "undecided") {
        if (!shouldCompress()) {
          if (chunk === undefined || chunk === null) {
            if (cb) return originalEnd(cb);
            return originalEnd();
          }
          return originalEnd(chunk, endEncoding, cb);
        }
        mode = "buffer";
      }
      flushBuffered(chunk, endEncoding, cb);
      return res;
    };

    next();
  };
}

/** Weak ETag for a JSON body: content-derived, stable across key order produced by the route. */
export function weakEtagForJson(body) {
  const serialized = JSON.stringify(body) ?? "";
  const digest = crypto.createHash("sha256").update(serialized).digest("base64url").slice(0, 27);
  return `W/"${digest}"`;
}

/**
 * Conditional GET/HEAD support for JSON history endpoints: sets a weak ETag and
 * `Cache-Control: private, no-cache`; Express's res.send answers a matching
 * If-None-Match with 304 automatically.
 */
export function conditionalJsonMiddleware({ paths = [], methods = ["GET", "HEAD"] } = {}) {
  const matchers = paths.map((entry) => (entry instanceof RegExp ? entry : new RegExp(entry)));
  return function conditionalJson(req, res, next) {
    if (!methods.includes(req.method)) return next();
    if (matchers.length && !matchers.some((matcher) => matcher.test(req.path))) return next();
    const originalJson = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        if (!res.getHeader("ETag")) res.setHeader("ETag", weakEtagForJson(body));
        if (!res.getHeader("Cache-Control")) res.setHeader("Cache-Control", PRIVATE_HISTORY_CACHE_CONTROL);
      }
      return originalJson(body);
    };
    next();
  };
}

/** Cache-Control value for a static file under `rootDir`. */
export function staticCacheControl(filePath, rootDir) {
  const relative = path.relative(rootDir, filePath).split(path.sep).join("/");
  if (relative.startsWith("assets/")) return IMMUTABLE_CACHE_CONTROL;
  return REVALIDATE_CACHE_CONTROL;
}

/** express.static options that give hashed /assets immutable caching and revalidate the shell. */
export function staticCacheOptions(rootDir) {
  return {
    etag: true,
    lastModified: true,
    setHeaders(res, filePath) {
      if (!res.getHeader("Cache-Control")) res.setHeader("Cache-Control", staticCacheControl(filePath, rootDir));
    },
  };
}

/** History endpoints that support ETag revalidation. */
export const HISTORY_CONDITIONAL_PATHS = [
  /^\/api\/sparks\/[^/]+\/(?:gpu-)?history$/,
  /^\/api\/fleet-energy\/history$/,
  /^\/api\/fleet-energy\/monthly$/,
  /^\/api\/llm-token-totals\/history$/,
  /^\/api\/llm-token-totals\/chart$/,
];
