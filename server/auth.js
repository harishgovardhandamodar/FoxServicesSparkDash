import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import os from "node:os";

export const SESSION_COOKIE = "foxdash_session";
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

/** Failed token attempts allowed per client inside the sliding window. */
const FAILED_AUTH_LIMIT = 10;
const FAILED_AUTH_WINDOW_MS = 5 * 60 * 1000;

export function configuredToken() {
  const token = process.env.FOXDASH_TOKEN || process.env.DASHBOARD_TOKEN || "";
  return token.trim();
}

/**
 * Optional read-only token (FOXDASH_READONLY_TOKEN): authenticates reads and
 * the live socket for kiosk/Home Assistant/Glance viewers, but mutations are
 * refused with 403. Only meaningful alongside an admin FOXDASH_TOKEN; on its
 * own it is ignored (there would be no admin left to mutate with).
 */
export function configuredReadonlyToken() {
  return String(process.env.FOXDASH_READONLY_TOKEN || "").trim();
}

/** Role for a candidate token: "admin", "readonly", or null. Admin wins ties. */
export function tokenRole(candidate) {
  const expected = configuredToken();
  if (!expected) return "admin";
  const value = typeof candidate === "string" ? candidate.trim() : "";
  if (!value) return null;
  if (tokensEqual(value, expected)) return "admin";
  const readonly = configuredReadonlyToken();
  if (readonly && tokensEqual(value, readonly)) return "readonly";
  return null;
}

export function isLoopbackBind(host) {
  return host === "localhost" || host === "::1" || /^127\./.test(host);
}

export function requireRemoteAuth(bindHost) {
  return !isLoopbackBind(bindHost);
}

/** Unset/empty/"1" allow a tokenless remote bind. Set "0" to fail closed. */
export function allowOpenRemote() {
  const v = process.env.FOXDASH_ALLOW_OPEN_REMOTE;
  if (v == null || v === "") return true;
  return v === "1";
}

/** This machine's own name, without the `.local` macOS appends to it. */
const SELF_NAME = os.hostname().toLowerCase().replace(/\.local$/, "");
let tailscaleName = "";

/** This machine's Tailscale MagicDNS name (`Self.DNSName`), so Tailscale Serve needs no setup. */
export function setTailscaleName(dnsName) {
  tailscaleName = String(dnsName || "").toLowerCase().replace(/\.$/, "");
}

function parseUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** Names that only reach this machine: neither a DNS-rebinding page nor another site can use them. */
function isOwnName(name) {
  if (name === "localhost" || name.endsWith(".localhost") || name === "[::1]") return true;
  if (isIP(name) === 4 && name.startsWith("127.")) return true;
  if (name === SELF_NAME || name === `${SELF_NAME}.local` || (tailscaleName && name === tailscaleName)) return true;
  const extra = (process.env.FOXDASH_ALLOWED_HOSTS || "").split(",");
  return extra.some((h) => parseUrl(`http://${h.trim()}`)?.hostname === name);
}

/** A rebinding page has to use the attacker's own name, so any IP literal is a safe Host too. */
function isAllowedHost(name) {
  return isOwnName(name) || isIP(name.replace(/^\[(.*)\]$/, "$1")) !== 0;
}

/**
 * On a loopback bind, the name a browser request is refused for, or "" to let it through.
 * Origin must match the request's own Host (same-origin) or be one of our own names, for a
 * proxy that rewrites Host to 127.0.0.1. A request without Host or Origin is not a browser's.
 */
function refusedName(req) {
  if (requireRemoteAuth(process.env.BIND_HOST || "127.0.0.1")) return "";
  // Neither a rebinding page nor another site can know the token.
  if (configuredToken() && authenticate(req).ok) return "";
  const { host, origin } = req.headers || {};
  const hostUrl = host ? parseUrl(`http://${host}`) : null;
  if (host && !(hostUrl && isAllowedHost(hostUrl.hostname))) return hostUrl?.hostname || String(host).slice(0, 100);
  if (!origin) return "";
  const originUrl = parseUrl(origin);
  if (originUrl && (originUrl.host === hostUrl?.host || isOwnName(originUrl.hostname))) return "";
  return originUrl?.hostname || String(origin).slice(0, 100);
}

const refusedLoggedAt = new Map();

/** Name the refused host at most once an hour, so the operator sees exactly what to allow. */
function logRefused(name) {
  const now = Date.now();
  if (now - (refusedLoggedAt.get(name) ?? -Infinity) < 60 * 60 * 1000) return;
  if (refusedLoggedAt.size >= 100) refusedLoggedAt.clear();
  refusedLoggedAt.set(name, now);
  console.warn(
    `[Fox-Dash] refused a request for ${JSON.stringify(name)} on a loopback bind. If that is how you reach this dashboard, add it to FOXDASH_ALLOWED_HOSTS.`
  );
}

function refuse(req, res, name) {
  logRefused(name);
  if (req.method === "GET" && /text\/html/.test(req.headers?.accept || "")) {
    const shown = name.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    return res
      .status(403)
      .type("html")
      .send(
        `<!doctype html><title>foxDash: host not allowed</title><p>foxDash does not answer to <b>${shown}</b>.</p>` +
          `<p>If that is how you reach this dashboard, such as a reverse proxy or a custom domain, add it to <code>FOXDASH_ALLOWED_HOSTS</code> (comma-separated) and restart foxDash.</p>`
      );
  }
  return res.status(403).json({ error: `foxDash does not answer to ${name} (add it to FOXDASH_ALLOWED_HOSTS if that is this dashboard's address)` });
}

function tokensEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Check a candidate against FOXDASH_TOKEN (independent of how it was supplied). */
export function verifyToken(candidate) {
  if (!configuredToken()) return true;
  return tokenRole(candidate) !== null;
}

/**
 * Stateless session cookie value derived from the configured token: changing
 * FOXDASH_TOKEN invalidates every browser session without a server-side store.
 */
export function sessionValue(token = configuredToken()) {
  if (!token) return "";
  return createHmac("sha256", token).update("foxdash-session-v1").digest("base64url");
}

function parseCookies(header) {
  const cookies = {};
  if (typeof header !== "string" || !header) return cookies;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name || name in cookies) continue;
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

function requestIsHttps(req) {
  if (req.secure) return true;
  const forwarded = req.headers?.["x-forwarded-proto"];
  return String(forwarded || "").split(",")[0].trim().toLowerCase() === "https";
}

/** Set-Cookie value for a browser session. HttpOnly keeps the token out of page scripts. */
export function sessionCookie(req, token = configuredToken()) {
  const value = sessionValue(token);
  if (!value) return "";
  const parts = [
    `${SESSION_COOKIE}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${SESSION_MAX_AGE_SECONDS}`,
  ];
  if (requestIsHttps(req)) parts.push("Secure");
  return parts.join("; ");
}

/** Set-Cookie value that removes the browser session cookie. */
export function clearSessionCookie(req) {
  const parts = [
    `${SESSION_COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    "Max-Age=0",
  ];
  if (requestIsHttps(req)) parts.push("Secure");
  return parts.join("; ");
}

function sessionCookieFromReq(req) {
  return parseCookies(req.headers?.cookie || "")[SESSION_COOKIE] || "";
}

function sessionMatches(req, expected = configuredToken()) {
  if (!expected) return false;
  const provided = sessionCookieFromReq(req);
  if (!provided) return false;
  const wanted = sessionValue(expected);
  return Boolean(wanted) && tokensEqual(provided, wanted);
}

function clientAddress(req) {
  return req?.ip || req?.socket?.remoteAddress || req?.connection?.remoteAddress || "unknown";
}

const failedAuth = new Map();

/** Wipe failed-auth counters (tests and token rotation). */
export function resetAuthRateLimits() {
  failedAuth.clear();
}

function pruneFailedAuth(now) {
  for (const [key, entry] of failedAuth) {
    if (entry.resetAt <= now) failedAuth.delete(key);
  }
}

/** Whether this client is currently blocked from trying more credentials. */
export function authRateLimited(req, now = Date.now()) {
  const entry = failedAuth.get(clientAddress(req));
  if (!entry) return { limited: false, retryAfterSeconds: 0 };
  if (entry.resetAt <= now) {
    failedAuth.delete(clientAddress(req));
    return { limited: false, retryAfterSeconds: 0 };
  }
  if (entry.count < FAILED_AUTH_LIMIT) return { limited: false, retryAfterSeconds: 0 };
  return { limited: true, retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
}

export function recordAuthFailure(req, now = Date.now()) {
  if (failedAuth.size >= 500) pruneFailedAuth(now);
  const key = clientAddress(req);
  let entry = failedAuth.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + FAILED_AUTH_WINDOW_MS };
    failedAuth.set(key, entry);
  }
  entry.count += 1;
  return entry.count;
}

export function clearAuthFailures(req) {
  failedAuth.delete(clientAddress(req));
}

export function extractBearer(req) {
  const header = req.headers?.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (match) return match[1].trim();
  const query = req.query ? req.query.token : queryTokenFromUrl(req.url);
  return typeof query === "string" ? query.trim() : "";
}

/** True when the request carried any credential worth counting as a failed guess. */
export function hasSuppliedCredential(req) {
  return Boolean(extractBearer(req) || sessionCookieFromReq(req));
}
const suppliedCredential = hasSuppliedCredential;

/**
 * The WebSocket upgrade hands verifyClient a raw IncomingMessage — Express has
 * not parsed it, so there is no req.query. Read `?token=` from the URL itself,
 * or the browser's socket (which cannot set headers) is always refused.
 */
function queryTokenFromUrl(url) {
  if (typeof url !== "string" || !url.includes("?")) return "";
  try {
    return new URL(url, "http://localhost").searchParams.get("token") || "";
  } catch {
    return "";
  }
}

export function authenticate(req) {
  const expected = configuredToken();
  if (!expected) return { ok: true, mode: "open-loopback", role: "admin" };
  const provided = extractBearer(req);
  if (provided) {
    const role = tokenRole(provided);
    if (role) return { ok: true, mode: "bearer", role };
    return { ok: false, status: 401, error: "Authentication required" };
  }
  if (sessionMatches(req)) return { ok: true, mode: "cookie", role: "admin" };
  const readonly = configuredReadonlyToken();
  if (readonly && sessionMatches(req, readonly)) return { ok: true, mode: "cookie", role: "readonly" };
  return { ok: false, status: 401, error: "Authentication required" };
}

function rejectUnauthenticated(req, res, result) {
  if (!suppliedCredential(req)) return res.status(result.status).json({ error: result.error });
  const limit = authRateLimited(req);
  if (limit.limited) {
    res.setHeader?.("Retry-After", String(limit.retryAfterSeconds));
    return res.status(429).json({
      error: "Too many failed authentication attempts. Try again later.",
      retryAfterSeconds: limit.retryAfterSeconds,
    });
  }
  recordAuthFailure(req);
  return res.status(result.status).json({ error: result.error });
}

/**
 * Loopback Host/Origin (DNS-rebinding) check on its own, for routes that must
 * answer before token auth (such as /api/auth/status).
 */
export function createHostGuardMiddleware() {
  return function hostGuard(req, res, next) {
    const refused = refusedName(req);
    if (refused) return refuse(req, res, refused);
    next();
  };
}

export function createAuthMiddleware() {
  return function authMiddleware(req, res, next) {
    const refused = refusedName(req);
    if (refused) return refuse(req, res, refused);
    const method = (req.method || "GET").toUpperCase();
    const mutating = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
    const remote = requireRemoteAuth(process.env.BIND_HOST || "127.0.0.1");
    if (!mutating && !remote && !configuredToken()) return next();
    if (!mutating && !remote) return next();
    if (!mutating && remote && !configuredToken()) {
      if (allowOpenRemote()) return next();
      return res.status(403).json({ error: "Remote access requires FOXDASH_TOKEN" });
    }
    // The built frontend must load before the app can ask for the token: the
    // SPA shell and its hashed assets carry no secrets, so on a tokened remote
    // bind they answer without auth (the loopback bind already serves every
    // GET open). API routes and the WebSocket stay token-gated; the app then
    // authenticates its own calls from localStorage (src/api/authToken.ts).
    // Case-insensitive, like Express routing: /API/sparks reaches the same handler as /api/sparks.
    if (!mutating && !/^\/(api|ws|metrics)(\/|$)/i.test(req.path || "")) return next();
    const result = authenticate(req);
    if (!result.ok) return rejectUnauthenticated(req, res, result);
    clearAuthFailures(req);
    if (mutating && result.role === "readonly") {
      return res.status(403).json({ error: "This token is read-only: mutations require FOXDASH_TOKEN" });
    }
    next();
  };
}

/**
 * What the UI needs to know before it asks for a token, and nothing more.
 * `tokenRequired` is true exactly when a configured token gates the WebSocket
 * upgrade and mutations (authorizeUpgrade / createAuthMiddleware both fall
 * through to authenticate(), which only checks once a token is set).
 * `authenticated` says whether this request's bearer/`?token=` would pass.
 * The token itself is never part of the response.
 */
export function authStatus(req) {
  const tokenRequired = Boolean(configuredToken());
  const auth = authenticate(req);
  return {
    tokenRequired,
    authenticated: auth.ok,
    role: auth.ok ? (auth.role ?? "admin") : null,
  };
}

export function authorizeUpgrade(req) {
  const refused = refusedName(req);
  if (refused) {
    logRefused(refused);
    return false;
  }
  const remote = requireRemoteAuth(process.env.BIND_HOST || "127.0.0.1");
  if (!remote && !configuredToken()) return true;
  const result = authenticate(req);
  if (result.ok) {
    clearAuthFailures(req);
    return true;
  }
  if (suppliedCredential(req)) {
    if (!authRateLimited(req).limited) recordAuthFailure(req);
  }
  return false;
}
