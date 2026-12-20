/**
 * Per-unit alert threshold overrides (Settings → Edit unit may set any of
 * these; blank/null inherits the global default). Shared by the server
 * registry/evaluator, the Overview exceptions, and the edit dialog.
 */
export const DEFAULT_ALERT_THRESHOLDS = Object.freeze({
  diskPct: 90,
  memoryWarnMb: 3072,
  memoryCriticalMb: 1536,
  linkMinMbps: 1000,
});

const TEMP_MIN = 40;
const TEMP_MAX = 110;

function bounded(value, min, max) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

/** Coerce untrusted input to stored overrides; invalid fields become null (inherit). */
export function sanitizeAlertThresholds(input) {
  if (!input || typeof input !== "object") return null;
  const clean = {
    gpuTempWarnC: bounded(input.gpuTempWarnC, TEMP_MIN, TEMP_MAX),
    gpuTempCriticalC: bounded(input.gpuTempCriticalC, TEMP_MIN, TEMP_MAX),
    diskPct: bounded(input.diskPct, 50, 99),
    memoryWarnFreeGb: bounded(input.memoryWarnFreeGb, 0.25, 64),
    memoryCriticalFreeGb: bounded(input.memoryCriticalFreeGb, 0.25, 64),
    linkMinGbps: bounded(input.linkMinGbps, 0.1, 100),
  };
  return Object.values(clean).every((v) => v == null) ? null : clean;
}

/**
 * Resolve effective thresholds: per-unit override wins, global temperature
 * settings fill the temperature pair, and anything still missing/invalid
 * falls back to the built-in defaults.
 */
export function effectiveAlertThresholds(overrides, globalTemps) {
  const o = sanitizeAlertThresholds(overrides) || {};
  let warnC = o.gpuTempWarnC ?? globalTemps?.warnC ?? 85;
  let criticalC = o.gpuTempCriticalC ?? globalTemps?.criticalC ?? 90;
  if (!(warnC < criticalC)) {
    warnC = globalTemps?.warnC ?? 85;
    criticalC = globalTemps?.criticalC ?? 90;
  }
  if (!(warnC < criticalC)) {
    warnC = 85;
    criticalC = 90;
  }
  const memWarnGb = o.memoryWarnFreeGb ?? DEFAULT_ALERT_THRESHOLDS.memoryWarnMb / 1024;
  const memCriticalGb = o.memoryCriticalFreeGb ?? DEFAULT_ALERT_THRESHOLDS.memoryCriticalMb / 1024;
  const memoryOk = memWarnGb > memCriticalGb;
  return {
    warnC,
    criticalC,
    diskPct: o.diskPct ?? DEFAULT_ALERT_THRESHOLDS.diskPct,
    memoryWarnMb: Math.round((memoryOk ? memWarnGb : DEFAULT_ALERT_THRESHOLDS.memoryWarnMb / 1024) * 1024),
    memoryCriticalMb: Math.round((memoryOk ? memCriticalGb : DEFAULT_ALERT_THRESHOLDS.memoryCriticalMb / 1024) * 1024),
    linkMinMbps: Math.round((o.linkMinGbps ?? DEFAULT_ALERT_THRESHOLDS.linkMinMbps / 1000) * 1000),
  };
}
