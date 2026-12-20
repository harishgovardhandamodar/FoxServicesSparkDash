import { useCallback, useSyncExternalStore } from "react";
import { fetchTokenHistory } from "./client";
import { fetchLlmTokenTotals } from "./llmTokenClient";
import type { TokenHistory } from "./types";
import type { LlmTokenSeriesTotals } from "./llmTokenTypes";

/**
 * Minimal shared (SWR-style) query cache: one in-flight fetch and one poll
 * timer per query, however many components subscribe, and the last good data
 * stays visible while a refresh is in flight or failing. Unsubscribing the
 * last component stops polling but keeps the cached value, so returning to
 * a page shows the last snapshot instantly and revalidates in the background.
 */
export interface SharedQueryState<T> {
  data: T | null;
  error: { message: string | null } | null;
}

export interface SharedQuery<T> {
  subscribe: (onChange: () => void) => () => void;
  getSnapshot: () => SharedQueryState<T>;
  refresh: () => void;
  loadNow: () => Promise<void>;
  resetForTests: () => void;
}

export function createSharedQuery<T>(fetcher: () => Promise<T>, pollMs: number): SharedQuery<T> {
  let data: T | null = null;
  let error: SharedQueryState<T>["error"] = null;
  let snapshot: SharedQueryState<T> = { data, error };
  const listeners = new Set<() => void>();
  let inflight: Promise<void> | null = null;
  let timer: number | undefined;
  let subscribers = 0;
  let lastFetchAt = 0;

  const emit = () => {
    snapshot = { data, error };
    listeners.forEach((fn) => fn());
  };

  const loadNow = (): Promise<void> => {
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        data = await fetcher();
        error = null;
      } catch (e) {
        // Keep the last good data; only the error is new.
        error = { message: e instanceof Error ? e.message : null };
      } finally {
        lastFetchAt = Date.now();
        inflight = null;
        emit();
      }
    })();
    return inflight;
  };

  const onVisible = () => {
    if (!document.hidden) void loadNow();
  };

  const subscribe = (onChange: () => void) => {
    listeners.add(onChange);
    subscribers += 1;
    if (subscribers === 1) {
      timer = window.setInterval(() => {
        if (!document.hidden) void loadNow();
      }, pollMs);
      document.addEventListener("visibilitychange", onVisible);
      if (!data || Date.now() - lastFetchAt >= pollMs) void loadNow();
    }
    return () => {
      listeners.delete(onChange);
      subscribers -= 1;
      if (subscribers === 0) {
        window.clearInterval(timer);
        timer = undefined;
        document.removeEventListener("visibilitychange", onVisible);
      }
    };
  };

  return {
    subscribe,
    getSnapshot: () => snapshot,
    refresh: () => {
      void loadNow();
    },
    loadNow,
    resetForTests: () => {
      data = null;
      error = null;
      lastFetchAt = 0;
      emit();
    },
  };
}

export function useSharedQuery<T>(query: SharedQuery<T>): SharedQueryState<T> & { refresh: () => void } {
  const state = useSyncExternalStore(query.subscribe, query.getSnapshot, query.getSnapshot);
  const refresh = useCallback(() => query.refresh(), [query]);
  return { ...state, refresh };
}

/** The bundle both Token totals and Cost compare poll: history + lifetime series. */
async function loadTokenUsageBundle(): Promise<{
  history: TokenHistory;
  lifetime: LlmTokenSeriesTotals[] | null;
  at: number;
}> {
  const [history, lifetime] = await Promise.all([
    fetchTokenHistory(),
    fetchLlmTokenTotals("all")
      .then((r) => r.series || [])
      .catch(() => null),
  ]);
  return { history, lifetime, at: Date.now() };
}

export type TokenUsage = Awaited<ReturnType<typeof loadTokenUsageBundle>>;

export const tokenUsageQuery: SharedQuery<TokenUsage> = createSharedQuery(loadTokenUsageBundle, 30_000);

export function useTokenUsage(): SharedQueryState<TokenUsage> & { refresh: () => void } {
  return useSharedQuery(tokenUsageQuery);
}

export function resetTokenUsageForTests(): void {
  tokenUsageQuery.resetForTests();
}
