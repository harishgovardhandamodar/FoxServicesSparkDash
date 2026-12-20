import type { SparkSnapshot } from "../api/types";

export type FleetExceptionId = "offline" | "throttle" | "disk" | "llm" | "tailnet";

export interface FleetException {
  id: FleetExceptionId;
  label: string;
  detail?: string;
  severity: "critical" | "warning";
}

export function formatTemperature(c: number, unit?: "celsius" | "fahrenheit"): string;
export function fleetExceptions(spark: SparkSnapshot, unit?: "celsius" | "fahrenheit", nowMs?: number): FleetException[];

/** Epoch ms until which a unit is in a maintenance window, or null. */
export function maintenanceUntilOf(spark: SparkSnapshot): number | null;

/** True while the unit's maintenance window is active (exceptions/alerts suppressed). */
export function isInMaintenance(spark: SparkSnapshot, nowMs?: number): boolean;
