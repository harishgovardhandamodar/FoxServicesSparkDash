/**
 * Fleet exceptions: the Overview strip's conditions (offline, thermal / hardware
 * throttle, disk, LLM, tailnet). One copy, read by the strip in the browser
 * (FleetAlertStrip.deriveAlerts) and by the server's alert notifications
 * (server/alerts/conditions.js), so the two can never disagree on what is wrong.
 */

import { effectiveAlertThresholds } from "./alertThresholds.js";

/** @param {number} c @param {"celsius"|"fahrenheit"} unit */
export function formatTemperature(c, unit = "celsius") {
  return unit === "fahrenheit" ? `${Math.round((c * 9) / 5 + 32)}°F` : `${Math.round(c)}°C`;
}

/**
 * The exceptions one unit has right now, in the strip's order.
 * @param {any} spark a SparkMonitor snapshot
 * @param {"celsius"|"fahrenheit"} [unit]
 * @returns {Array<{ id: "offline"|"throttle"|"disk"|"llm"|"tailnet", label: string, detail?: string, severity: "critical"|"warning" }>}
 */
/** Epoch ms until which a unit is in a maintenance window, or null. */
export function maintenanceUntilOf(spark) {
  const v = Number(spark?.maintenanceUntil);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** True while the unit's maintenance window is active (exceptions/alerts suppressed). */
export function isInMaintenance(spark, nowMs = Date.now()) {
  const until = maintenanceUntilOf(spark);
  return until != null && until > nowMs;
}

export function fleetExceptions(spark, unit = "celsius", nowMs = Date.now()) {
  const out = [];
  if (!spark) return out;
  // Planned maintenance silences the strip (and, server-side, notifications):
  // metrics keep collecting, the unit just stops alarming anyone.
  if (isInMaintenance(spark, nowMs)) return out;
  const metrics = spark.metrics || {};
  if (!spark.online) out.push({ id: "offline", label: "Host unreachable", severity: "critical" });
  const th = metrics.gpu?.throttle;
  // A software power cap on an idle GPU is normal; only thermal / hardware slowdown is an alert.
  if (th?.thermal || th?.hwSlowdown) {
    const bits = [];
    const temp = metrics.gpu?.temperature;
    if (temp) bits.push(`GPU at ${formatTemperature(temp, unit)}`);
    if (th.smClockMHz) bits.push(`SM clock ${(th.smClockMHz / 1000).toFixed(1)} GHz${th.smClockPct != null ? ` (${Math.round(th.smClockPct)}% of max)` : ""}`);
    out.push({
      id: "throttle",
      label: th.thermal ? "is thermal throttling" : "has a hardware slowdown",
      detail: [th.detail, ...bits].filter(Boolean).join(" · "),
      severity: "critical",
    });
  }
  const storage = Array.isArray(metrics.storage) ? metrics.storage : [];
  const diskPct = effectiveAlertThresholds(spark.alertThresholds).diskPct;
  if (storage.some((disk) => disk.percentage >= diskPct)) out.push({ id: "disk", label: `storage is at or above ${diskPct}%`, severity: "warning" });
  const llm = Array.isArray(metrics.llm) ? metrics.llm : [];
  if (spark.llmMonitoring !== false && llm.length > 0 && llm.every((l) => !l.available)) out.push({ id: "llm", label: "LLM is unavailable", severity: "warning" });
  const ts = metrics.tailscale;
  if (spark.tailscaleMonitoring && ts && (!ts.available || ts.online === false)) out.push({ id: "tailnet", label: "tailnet is unavailable", severity: "warning" });
  return out;
}
