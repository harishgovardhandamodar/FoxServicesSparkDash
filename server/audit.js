/**
 * Mutation audit trail: every mutating /api request (settings saves, spark
 * edits/deletes, resets/clears, imports, restarts, bench starts…) lands in
 * the Activity event log with its method, path, outcome status and the
 * credential role behind it. Mounted ahead of the auth middleware so refused
 * attempts (401/403) are recorded too; token sign-in/out are recorded by
 * their own handlers in index.js. Paths carry no query string, and no token
 * or body content is ever recorded.
 */
import { authenticate } from "./auth.js";

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function sparkIdFromPath(path) {
  const match = /^\/api\/sparks\/([^/]+)/i.exec(path);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function createAuditMiddleware({ record } = {}) {
  return function auditMiddleware(req, res, next) {
    const method = String(req.method || "GET").toUpperCase();
    const path = String(req.path || "");
    if (!MUTATING.has(method) || !/^\/api(\/|$)/i.test(path)) return next();

    res.on?.("finish", () => {
      try {
        const status = res.statusCode ?? 0;
        const auth = authenticate(req);
        const role = auth.ok ? (auth.role ?? "admin") : null;
        const sparkId = sparkIdFromPath(path);
        record({
          type: "api.mutation",
          severity: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
          sparkId,
          message: `${method} ${path} (${role ?? "unauthenticated"}) → ${status}`,
          data: { method, path, status, role, sparkId },
        });
      } catch {
        /* auditing must never break the request it just served */
      }
    });
    return next();
  };
}
