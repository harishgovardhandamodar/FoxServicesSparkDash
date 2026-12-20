/** Per-unit alert threshold overrides; null/absent fields inherit the global defaults. */
export interface AlertThresholds {
  gpuTempWarnC?: number | null;
  gpuTempCriticalC?: number | null;
  diskPct?: number | null;
  memoryWarnFreeGb?: number | null;
  memoryCriticalFreeGb?: number | null;
  linkMinGbps?: number | null;
}

export interface EffectiveAlertThresholds {
  warnC: number;
  criticalC: number;
  diskPct: number;
  memoryWarnMb: number;
  memoryCriticalMb: number;
  linkMinMbps: number;
}

export const DEFAULT_ALERT_THRESHOLDS: { diskPct: number; memoryWarnMb: number; memoryCriticalMb: number; linkMinMbps: number };

/** Coerce untrusted input to stored overrides; invalid fields become null (inherit). Returns null when nothing is set. */
export function sanitizeAlertThresholds(input: unknown): AlertThresholds | null;

/** Resolve effective thresholds: per-unit override wins, global temperatures fill the pair, defaults last. */
export function effectiveAlertThresholds(
  overrides: AlertThresholds | null | undefined,
  globalTemps?: { warnC?: number; criticalC?: number } | null
): EffectiveAlertThresholds;
