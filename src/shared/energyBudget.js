/**
 * Monthly energy budget math shared by the server alert condition and the
 * Energy page forecast. Pure functions over plain numbers/timestamps.
 */

/** Fraction of the monthly budget already used; null when no budget is set. */
export function budgetFraction(monthKwh, budgetKwh) {
  if (budgetKwh == null || !Number.isFinite(budgetKwh) || budgetKwh <= 0) return null;
  if (!Number.isFinite(monthKwh) || monthKwh < 0) return null;
  return monthKwh / budgetKwh;
}

/**
 * Projected month-end usage at the current pace: month-to-date scaled by
 * (full month / elapsed so far). Null before the month starts; a closed
 * month projects to its actual total.
 */
export function projectMonthEndKwh({ monthKwh, monthStartMs, monthEndMs, nowMs }) {
  if (!Number.isFinite(monthKwh) || monthKwh < 0) return null;
  if (!Number.isFinite(monthStartMs) || !Number.isFinite(monthEndMs) || monthEndMs <= monthStartMs) return null;
  if (!Number.isFinite(nowMs) || nowMs <= monthStartMs) return null;
  if (nowMs >= monthEndMs) return monthKwh;
  const elapsed = nowMs - monthStartMs;
  const total = monthEndMs - monthStartMs;
  return (monthKwh / elapsed) * total;
}

/** Alert level for budget notifications: critical at ≥100%, warning at ≥80%. */
export function budgetAlertLevel(monthKwh, budgetKwh) {
  const fraction = budgetFraction(monthKwh, budgetKwh);
  if (fraction == null) return null;
  if (fraction >= 1) return "critical";
  if (fraction >= 0.8) return "warning";
  return null;
}
