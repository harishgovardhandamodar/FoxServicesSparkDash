/** Monthly energy budget math shared by the server alert condition and the Energy page forecast. */
export function budgetFraction(monthKwh: number | null | undefined, budgetKwh: number | null | undefined): number | null;

/** Projected month-end usage at the current pace; null before the month starts. */
export function projectMonthEndKwh(input: {
  monthKwh: number;
  monthStartMs: number;
  monthEndMs: number;
  nowMs: number;
}): number | null;

/** Alert level for budget notifications: "critical" at ≥100%, "warning" at ≥80%, else null. */
export function budgetAlertLevel(monthKwh: number | null | undefined, budgetKwh: number | null | undefined): "critical" | "warning" | null;
