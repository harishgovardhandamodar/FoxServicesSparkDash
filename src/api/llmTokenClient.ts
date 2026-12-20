/**
 * Local-only API client for the llm-token-totals feature.
 * Sits outside src/api/client.ts so upstream merges never touch it.
 * apiFetch is a small local copy: client.ts does not export it, and importing
 * client.ts would pull its other handlers into any lazy chunk.
 *
 * Successful responses are cached in localStorage (one entry per range path)
 * so Token totals / Cost compare can show last-known totals when the server
 * is unreachable (offline read-only mode); a cache hit never masks a 401.
 */
import type { LlmTokenRange, LlmTokenTotalsResponse, LlmRequestsResponse } from "./llmTokenTypes";
import { authHeaders, reportAuthRequired } from "./authToken";

const CACHE_STORAGE_KEY = "foxdash.llmTotals.cache.v1";
const CACHE_ENTRY_MAX_BYTES = 512 * 1024;

export function fetchLlmTokenTotals(range?: LlmTokenRange): Promise<LlmTokenTotalsResponse> {
  return apiFetch(range && range !== "all" ? `/api/llm-token-totals?range=${range}` : "/api/llm-token-totals");
}

/** Recent per-request rows captured by the Fox-services gateways (sanitized; no prompt text). */
export function fetchLlmRequests(limit = 1000): Promise<LlmRequestsResponse> {
  return apiFetch(`/api/llm-requests?limit=${limit}`);
}

function readCachedTotals(path: string): unknown | null {
  try {
    const raw = localStorage.getItem(CACHE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return parsed && typeof parsed === "object" ? (parsed[path] ?? null) : null;
  } catch {
    return null;
  }
}

function writeCachedTotals(path: string, body: unknown): void {
  try {
    if (JSON.stringify(body).length > CACHE_ENTRY_MAX_BYTES) return;
    let entries: Record<string, unknown> = {};
    try {
      const raw = localStorage.getItem(CACHE_STORAGE_KEY);
      entries = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      entries = {};
    }
    entries[path] = body;
    localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(entries));
  } catch {
    /* storage unavailable: totals just do not survive a reload */
  }
}

async function apiFetch<T>(path: string, opts?: RequestInit): Promise<T> {
  const cached = readCachedTotals(path) as T | null;
  let res: Response;
  try {
    res = await fetch(path, { headers: { ...authHeaders(), ...(opts?.headers as Record<string, string> | undefined) } });
  } catch (err) {
    if (cached) return cached;
    throw err;
  }
  if (!res.ok) {
    if (res.status >= 500 && cached) return cached;
    if (res.status === 401) reportAuthRequired();
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  const body = (await res.json()) as T;
  writeCachedTotals(path, body);
  return body;
}
