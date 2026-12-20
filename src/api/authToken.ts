/**
 * The browser's credential for the Fox-Dash server (FOXDASH_TOKEN).
 *
 * Preferred flow: the user types the token once; POST /api/auth/login exchanges
 * it for an HttpOnly, SameSite=Strict session cookie derived from the server's
 * token. The token itself is then no longer kept in localStorage or readable by
 * page scripts. Bearer tokens stay supported for API clients and as a fallback
 * when the server is unreachable or predates the cookie exchange.
 *
 * Every caller reads the credential live through getToken()/authHeaders(), so
 * saving a new token takes effect on the next request without a reload. Storage
 * can throw (private mode, blocked site data); a failed read is treated as "no
 * token".
 *
 * Two signals let the app react without the API layer knowing about React:
 * - onTokenChange: credentials changed (useSnapshot reconnects the WebSocket)
 * - onAuthRequired: the server rejected our credentials (App opens the dialog)
 */

const STORAGE_KEY = "foxdashToken";

/** True after a successful token→cookie exchange (or when status confirms one). */
let sessionActive = false;

/** Role of the current credential ("admin" | "readonly"), once the server has told us. */
export type AuthRole = "admin" | "readonly";
let currentRole: AuthRole | null = null;

export function getRole(): AuthRole | null {
  return currentRole;
}

function setRole(role: AuthRole | null): void {
  if (role === currentRole) return;
  currentRole = role;
  emit(roleListeners, role);
}

export function getToken(): string {
  try {
    return (typeof localStorage !== "undefined" && localStorage.getItem(STORAGE_KEY)) || "";
  } catch {
    return "";
  }
}

export function hasSession(): boolean {
  return sessionActive;
}

/** A credential exists: either the HttpOnly session cookie or a legacy local token. */
export function hasCredential(): boolean {
  return sessionActive || getToken() !== "";
}

/** Opaque key that changes when the credential state changes (for prompt suppression). */
export function credentialKey(): string {
  const token = getToken();
  if (token) return `token:${token}`;
  return sessionActive ? "session" : "none";
}

function removeStoredToken(): boolean {
  const had = getToken() !== "";
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* storage unavailable */
  }
  return had;
}

export function setToken(token: string): void {
  const next = token.trim();
  if (!next) {
    clearToken();
    return;
  }
  if (next === getToken()) return;
  setRole(null);
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* storage unavailable — the token cannot persist */
  }
  emit(tokenListeners, next);
}

export function clearToken(): void {
  const had = removeStoredToken();
  if (had) {
    setRole(null);
    emit(tokenListeners, "");
  }
}

export function authHeaders(token: string = getToken()): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// ─── Cookie session exchange ─────────────────────────────

export type LoginOutcome = "session" | "local" | "rejected" | "rateLimited";

/**
 * Exchange a token for the server's HttpOnly session cookie. On success any
 * localStorage copy is removed; on an unreachable/older server the token is kept
 * locally so the existing bearer flow still works.
 */
export async function loginWithToken(token: string): Promise<LoginOutcome> {
  const next = token.trim();
  if (!next) return "rejected";
  let res: Response;
  try {
    res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: next }),
    });
  } catch {
    sessionActive = false;
    setToken(next);
    return "local";
  }
  if (res.status === 401) return "rejected";
  if (res.status === 429) return "rateLimited";
  if (!res.ok) {
    // 404/405 on an older server, or a transient error: keep the bearer fallback.
    sessionActive = false;
    setToken(next);
    return "local";
  }
  sessionActive = true;
  const body = (await res.json().catch(() => null)) as { role?: string } | null;
  setRole(body?.role === "readonly" ? "readonly" : "admin");
  removeStoredToken();
  emit(tokenListeners, getToken());
  return "session";
}

/** Clear both the HttpOnly cookie session and any local token copy. */
export async function logoutSession(): Promise<void> {
  sessionActive = false;
  setRole(null);
  removeStoredToken();
  try {
    await fetch("/api/auth/logout", { method: "POST" });
  } catch {
    /* best effort: clearing local state is what this browser can do offline */
  }
  emit(tokenListeners, "");
}

// ─── Signals ──────────────────────────────────────────────

/** "rejected": the server refused the request; "manual": the user asked to change it. */
export type AuthPromptReason = "rejected" | "manual";

type Listener<T> = (value: T) => void;
const tokenListeners = new Set<Listener<string>>();
const roleListeners = new Set<Listener<AuthRole | null>>();
const authRequiredListeners = new Set<Listener<AuthPromptReason>>();

function emit<T>(listeners: Set<Listener<T>>, value: T) {
  for (const listener of [...listeners]) listener(value);
}

function subscribe<T>(listeners: Set<Listener<T>>, listener: Listener<T>): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function onTokenChange(listener: Listener<string>): () => void {
  return subscribe(tokenListeners, listener);
}

export function onRoleChange(listener: Listener<AuthRole | null>): () => void {
  return subscribe(roleListeners, listener);
}

export function onAuthRequired(listener: Listener<AuthPromptReason>): () => void {
  return subscribe(authRequiredListeners, listener);
}

/** Called by the API layer on a 401 (or a WebSocket refused for the token). */
export function reportAuthRequired(): void {
  emit(authRequiredListeners, "rejected");
}

/** Open the token dialog on purpose (Settings → Change). */
export function requestTokenPrompt(): void {
  emit(authRequiredListeners, "manual");
}

// ─── Server status ────────────────────────────────────────

export interface AuthStatus {
  /** A token is configured and gates the WebSocket and mutations. */
  tokenRequired: boolean;
  /** The credentials sent with this request would pass. */
  authenticated: boolean;
  /** Role of the credential sent: full admin, or read-only viewer. */
  role: AuthRole | null;
}

/**
 * Ask the server whether a token is needed and whether `token` (default: the
 * stored one) satisfies it. Served ahead of the auth middleware, so it answers
 * even when the token is missing or wrong. When no local token is present, an
 * authenticated answer also confirms an existing HttpOnly cookie session.
 */
export async function fetchAuthStatus(token: string = getToken()): Promise<AuthStatus> {
  const res = await fetch("/api/auth/status", { headers: authHeaders(token) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as Partial<AuthStatus>;
  const status: AuthStatus = {
    tokenRequired: Boolean(body.tokenRequired),
    authenticated: Boolean(body.authenticated),
    role: body.role === "readonly" ? "readonly" : body.role === "admin" ? "admin" : null,
  };
  if (!token && status.tokenRequired) sessionActive = status.authenticated;
  // Only a check of the *current* credential (stored token or cookie session)
  // may move the tracked role; candidate checks from the dialog must not.
  if (token === getToken()) {
    setRole(status.authenticated ? (status.role ?? "admin") : null);
  }
  return status;
}
