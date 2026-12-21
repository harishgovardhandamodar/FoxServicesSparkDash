/**
 * Pure helpers for the Temps page: range definitions and turning the server's
 * `gpu-history` arrays into drawable per-card temperature series (no React, no I/O).
 */
import type { GpuHistoryResponse } from "../../api/client";
import type { Pt } from "../SparkPage/chartMath";

export type TempsRange = "24h" | "7d" | "14d" | "30d" | "custom";

export interface TempsRangeDef {
  id: TempsRange;
  ms: number;
}

export const TEMPS_RANGES: TempsRangeDef[] = [
  { id: "24h", ms: 24 * 3600_000 },
  { id: "7d", ms: 7 * 24 * 3600_000 },
  { id: "14d", ms: 14 * 24 * 3600_000 },
  { id: "30d", ms: 30 * 24 * 3600_000 },
  { id: "custom", ms: 0 },
];

/** The selected range id, or the default when the stored preference is unknown. */
export function parseTempsRange(raw: string | null): TempsRange {
  return TEMPS_RANGES.some((r) => r.id === raw) ? (raw as TempsRange) : "24h";
}

export interface TempSeries {
  key: string;
  label: string;
  /** Celsius readings parallel to the response's `t` array; null where the card had no reading. */
  c: Array<number | null>;
}

/**
 * One temperature series per card on a multi-GPU host, or a single aggregate series
 * otherwise (a single card IS the aggregate, so "GPU 0" would say nothing new).
 */
export function tempSeriesOf(resp: GpuHistoryResponse): TempSeries[] {
  if (resp.gpus && resp.gpus.length > 1) {
    return resp.gpus.map((g) => ({ key: `gpu${g.index}`, label: g.name || `GPU ${g.index}`, c: g.c }));
  }
  return [{ key: "agg", label: "GPU temperature", c: resp.c }];
}

/** Pair timestamps with temperatures, dropping nulls so gaps become segment breaks. */
export function toPoints(t: readonly number[], c: ReadonlyArray<number | null>): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i < t.length; i++) {
    const v = c[i];
    if (v == null || !Number.isFinite(v)) continue;
    out.push({ at: t[i], value: v });
  }
  return out;
}

export interface TempStats {
  min: number;
  max: number;
  avg: number;
  /** Latest reading's temperature, or null when there are no points. */
  now: number | null;
}

/** Min / max / average / latest over one series' in-range points; null when empty. */
export function seriesStats(pts: readonly Pt[]): TempStats | null {
  if (!pts.length) return null;
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (const p of pts) {
    if (p.value < min) min = p.value;
    if (p.value > max) max = p.value;
    sum += p.value;
  }
  return { min, max, avg: sum / pts.length, now: pts[pts.length - 1].value };
}

export interface TempDomain {
  lo: number;
  hi: number;
  ticks: number[];
}

/**
 * Y-axis domain for a card: padded a little past the data and snapped to
 * 5 °C steps, so an idle 38–42 °C range fills its chart instead of hugging
 * the bottom of a fixed 0–100 °C axis. The stats strip carries the exact
 * numbers, so cross-card comparison does not depend on the axis.
 */
export function tempDomain(values: readonly number[]): TempDomain {
  if (!values.length) return { lo: 0, hi: 100, ticks: [0, 25, 50, 75, 100] };
  let vMin = Infinity;
  let vMax = -Infinity;
  for (const v of values) {
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }
  const pad = Math.max(4, (vMax - vMin) * 0.15);
  const lo = Math.max(0, Math.floor((vMin - pad) / 5) * 5);
  let hi = Math.min(110, Math.ceil((vMax + pad) / 5) * 5);
  if (hi - lo < 20) hi = Math.min(110, lo + 20);
  const span = hi - lo;
  const step = [5, 10, 20, 25, 50].find((s) => span / s <= 6) ?? 50;
  const ticks: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(v);
  return { lo, hi, ticks };
}

/** "−24 h" / "−7 d" style relative axis labels: [start, mid]; the page appends "now". */
export function tempsAxisLabels(windowMs: number): [string, string] {
  const fmt = (ms: number) => {
    const hours = ms / 3_600_000;
    if (hours >= 48) return `−${Math.round((hours / 24) * 10) / 10} d`;
    return `−${Math.round(hours)} h`;
  };
  return [fmt(windowMs), fmt(windowMs / 2)];
}
