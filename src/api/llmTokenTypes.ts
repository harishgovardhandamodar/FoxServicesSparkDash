/**
 * Local-only types for the llm-token-totals feature.
 * Kept outside src/api/types.ts so upstream merges never touch it.
 */

/** Cumulative token totals for one model on one series (spark + LLM port). */
export interface LlmTokenModelTotals {
  modelId: string;
  promptTokens: number;
  completionTokens: number;
  /** Prefix-cache served subset of promptTokens (0 when the backend does not report the split). */
  cachedTokens: number;
  /**
   * Whether the backend reports the cache split at all. `false` = `cachedTokens` is not
   * a measured value (the engine publishes no prefix-cache counter), so it must render as
   * "unknown" instead of a 0 % hit rate. Absent on older data (treated as reported).
   */
  cacheReported?: boolean;
  /**
   * Prompt tokens credited while the engine published no cached-prompt counter: neither
   * cached nor computed. Absent on older data (then `cacheReported: false` means all of it).
   */
  unreportedPromptTokens?: number;
  lastSeenAt: number;
}

/** One series = one (sparkId, port) LLM endpoint, or an external usage source. */
export interface LlmTokenSeriesTotals {
  sparkId: string;
  port: number;
  /** Human-readable source label for external usage sources (e.g. Fox-services). */
  label?: string;
  /** True when the series is imported from an external source rather than an LLM probe. */
  external?: boolean;
  updatedAt: number | null;
  lastModelId: string | null;
  totals: { promptTokens: number; completionTokens: number; cachedTokens: number; cacheReported?: boolean; unreportedPromptTokens?: number };
  models: LlmTokenModelTotals[];
}

export interface LlmTokenTotalsResponse {
  /** "all" or the normalized window echo for ranged queries. */
  range: "all" | "today" | "1h" | "6h" | "7d" | "14d" | "30d";
  series: LlmTokenSeriesTotals[];
}

/** Range keys for the totals dropdown (server validates the same set). */
export type LlmTokenRange = LlmTokenTotalsResponse["range"];

/** One sanitized per-request row captured by a Fox-services gateway (never prompt text). */
export interface LlmRequestRow {
  id: number;
  ts: number;
  gateway: string;
  gatewayLabel: string;
  host: string | null;
  servingNodeId: string | null;
  service: string | null;
  model: string | null;
  originalModel: string | null;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  durationMs: number;
  queueMs: number;
  status: string | null;
  failReason: string | null;
  routeReason: string | null;
  requestor: string | null;
  queryType: string | null;
  requestId: string | null;
  userAgent: string | null;
  piiTotal: number;
}

export interface LlmRequestsResponse {
  enabled: boolean;
  gateways: Array<{ sourceId: string; label: string; host: string | null; port: number }>;
  requests: LlmRequestRow[];
}
