import { useEffect, useRef, useState } from "react";
import { fetchLlmTokenTotals } from "../../api/llmTokenClient";
import { fetchEnergyHistory, fetchFleetEnergy, fetchTokenHistory } from "../../api/client";
import { rowNodeWh } from "../EnergyPage/energyStats";
import type { AlertInstance, EnergyHistory, SparkSnapshot, TokenHistory } from "../../api/types";

/**
 * "Changed since last visit" digest: compares the current fleet (online
 * units, firing alerts, today's token total, rolling 24 h energy) with the
 * baseline captured at the previous Overview visit, persisted only in this
 * browser. The baseline is refreshed on dismiss (or silently when nothing
 * changed), so each visit reports only what happened since the last one.
 */
export const VISIT_BASELINE_KEY = "foxdash.visit.baseline.v1";

export interface VisitBaseline {
  savedAt: number;
  /** sparkId → display name for units online at capture time. */
  online: Record<string, string>;
  /** alert key → "Unit: label" for alerts firing at capture time. */
  alerts: Record<string, string>;
  tokensToday: number | null;
  energy24hKwh: number | null;
}

export interface VisitDigest {
  newAlertLabels: string[];
  resolvedAlertLabels: string[];
  cameOnline: string[];
  wentOffline: string[];
  tokenDelta: number | null;
  energyDeltaKwh: number | null;
  /** Rolling last-24h tokens minus the previous 24h (previous-window trend). */
  tokenTrendDelta: number | null;
  /** Rolling last-24h energy minus the previous 24h, in kWh (previous-window trend). */
  energyTrendDeltaKwh: number | null;
}

/** Extra capture-time inputs for the previous-window trends (not persisted). */
export interface VisitTrendInputs {
  tokensPrev24h: number | null;
  energyPrev24hKwh: number | null;
}

const HOUR_MS = 3_600_000;

/** "2026-12-19T14" (UTC hour key) → epoch ms of the hour start. */
function hourKeyStartMs(key: string): number {
  return Date.parse(`${key}:00:00Z`);
}

/**
 * Tokens in the 24h window before the rolling last-24h "today" window, from
 * the hourly history. Null unless the retained hours fully cover that window
 * (a partial window would fake a trend), matching the detail tabs' guard.
 */
export function tokensPrevious24h(history: TokenHistory, now: number): number | null {
  // Bucket-aligned like the server's rolling ranges: the 24 hour keys before
  // the last-24-keys window.
  const anchor = Math.floor(now / HOUR_MS) * HOUR_MS;
  const start = anchor - 48 * HOUR_MS;
  const firstHourMs = history.firstHour ? hourKeyStartMs(history.firstHour) : Number.NaN;
  if (!Number.isFinite(firstHourMs) || firstHourMs > start + HOUR_MS) return null;
  let total = 0;
  let seen = false;
  for (const row of history.hour) {
    const t = hourKeyStartMs(row.t);
    if (t >= start && t < anchor - 24 * HOUR_MS) {
      total += (row.promptTokens || 0) + (row.completionTokens || 0);
      seen = true;
    }
  }
  return seen ? total : null;
}

/**
 * Fleet energy (kWh) in the 24h window before the rolling last-24h window,
 * from the hourly energy history — summed per node exactly like the Energy
 * page's previous-period delta (the fleet-total fields are zero unless every
 * node reported). Null unless at least 75% of the window's hours are covered
 * by at least one node.
 */
export function energyPrevious24hKwh(history: EnergyHistory, now: number): number | null {
  const anchor = Math.floor(now / HOUR_MS) * HOUR_MS;
  const start = anchor - 48 * HOUR_MS;
  const end = anchor - 24 * HOUR_MS;
  let wh = 0;
  let coveredMs = 0;
  for (const row of history.hourly) {
    if (row.t < start || row.t >= end) continue;
    wh += rowNodeWh(row);
    const longestNodeMs = Math.max(0, ...Object.values(row.nodeCoverageMs ?? {}).map((v) => (Number.isFinite(v) ? v : 0)));
    coveredMs += Math.min(HOUR_MS, longestNodeMs);
  }
  if (coveredMs < 0.75 * 24 * HOUR_MS) return null;
  return wh / 1000;
}

export function readVisitBaseline(): VisitBaseline | null {
  try {
    const raw = localStorage.getItem(VISIT_BASELINE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<VisitBaseline>;
    if (!Number.isFinite(parsed.savedAt) || typeof parsed.online !== "object" || parsed.online === null) return null;
    return {
      savedAt: Number(parsed.savedAt),
      online: parsed.online as Record<string, string>,
      alerts: (typeof parsed.alerts === "object" && parsed.alerts) || {},
      tokensToday: Number.isFinite(parsed.tokensToday) ? Number(parsed.tokensToday) : null,
      energy24hKwh: Number.isFinite(parsed.energy24hKwh) ? Number(parsed.energy24hKwh) : null,
    };
  } catch {
    return null;
  }
}

export function writeVisitBaseline(baseline: VisitBaseline): void {
  try {
    localStorage.setItem(VISIT_BASELINE_KEY, JSON.stringify(baseline));
  } catch {
    /* private mode: the digest just starts over next visit */
  }
}

function sameLocalDay(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
}

export function computeVisitDigest(
  baseline: VisitBaseline,
  current: Omit<VisitBaseline, "savedAt"> & { now: number } & Partial<VisitTrendInputs>
): VisitDigest {
  const newAlertLabels = Object.entries(current.alerts)
    .filter(([key]) => !(key in baseline.alerts))
    .map(([, label]) => label);
  const resolvedAlertLabels = Object.entries(baseline.alerts)
    .filter(([key]) => !(key in current.alerts))
    .map(([, label]) => label);
  const cameOnline = Object.entries(current.online)
    .filter(([id]) => !(id in baseline.online))
    .map(([, name]) => name);
  const wentOffline = Object.entries(baseline.online)
    .filter(([id]) => !(id in current.online))
    .map(([, name]) => name);
  // Today's token total only compares within the same local day (it resets at midnight).
  const tokenDelta =
    baseline.tokensToday != null && current.tokensToday != null && sameLocalDay(baseline.savedAt, current.now)
      ? current.tokensToday - baseline.tokensToday
      : null;
  const energyDeltaKwh =
    baseline.energy24hKwh != null && current.energy24hKwh != null ? current.energy24hKwh - baseline.energy24hKwh : null;
  // Previous-window trends (the same comparison the Tokens/Energy detail
  // tabs show for their ranges): rolling 24h now vs the 24h before it.
  const tokenTrendDelta =
    current.tokensToday != null && current.tokensPrev24h != null ? current.tokensToday - current.tokensPrev24h : null;
  const energyTrendDeltaKwh =
    current.energy24hKwh != null && current.energyPrev24hKwh != null
      ? current.energy24hKwh - current.energyPrev24hKwh
      : null;
  return { newAlertLabels, resolvedAlertLabels, cameOnline, wentOffline, tokenDelta, energyDeltaKwh, tokenTrendDelta, energyTrendDeltaKwh };
}

export function digestHasChanges(digest: VisitDigest): boolean {
  return (
    digest.newAlertLabels.length > 0 ||
    digest.resolvedAlertLabels.length > 0 ||
    digest.cameOnline.length > 0 ||
    digest.wentOffline.length > 0 ||
    (digest.tokenDelta != null && digest.tokenDelta !== 0) ||
    (digest.energyDeltaKwh != null && Math.abs(digest.energyDeltaKwh) >= 0.01)
  );
}

async function fetchTokensToday(): Promise<number | null> {
  try {
    const res = await fetchLlmTokenTotals("today");
    let total = 0;
    for (const s of res.series ?? []) for (const m of s.models ?? []) total += (m.promptTokens || 0) + (m.completionTokens || 0);
    return total;
  } catch {
    return null;
  }
}

async function fetchTokensPrev24h(now: number): Promise<number | null> {
  try {
    return tokensPrevious24h(await fetchTokenHistory(), now);
  } catch {
    return null;
  }
}

async function fetchEnergyPrev24h(now: number): Promise<number | null> {
  try {
    return energyPrevious24hKwh(await fetchEnergyHistory(), now);
  } catch {
    return null;
  }
}

async function fetchEnergy24h(): Promise<number | null> {
  try {
    const res = await fetchFleetEnergy();
    return res.energy24hKwh ?? res.wall?.energy24hKwh ?? null;
  } catch {
    return null;
  }
}

/**
 * Capture once per Overview mount (after the first non-empty snapshot):
 * compare with the stored baseline, show the banner when anything changed,
 * and re-baseline silently when nothing did. Dismissing re-baselines too.
 */
export function useVisitDigest(
  sparks: readonly SparkSnapshot[],
  serverAlerts: readonly AlertInstance[] | null
): { digest: VisitDigest | null; dismiss: () => void } {
  const [digest, setDigest] = useState<VisitDigest | null>(null);
  const captured = useRef(false);
  const pendingBaseline = useRef<VisitBaseline | null>(null);

  useEffect(() => {
    if (captured.current || sparks.length === 0) return;
    captured.current = true;
    const online: Record<string, string> = {};
    for (const s of sparks) if (s.online) online[s.id] = s.name || s.id;
    const alerts: Record<string, string> = {};
    for (const a of serverAlerts ?? []) alerts[a.key] = `${a.unitName}: ${a.label}`;

    let cancelled = false;
    const captureNow = Date.now();
    void Promise.all([
      fetchTokensToday(),
      fetchEnergy24h(),
      fetchTokensPrev24h(captureNow),
      fetchEnergyPrev24h(captureNow),
    ]).then(([tokensToday, energy24hKwh, tokensPrev24h, energyPrev24hKwh]) => {
      if (cancelled) return;
      const now = Date.now();
      const next: VisitBaseline = { savedAt: now, online, alerts, tokensToday, energy24hKwh };
      pendingBaseline.current = next;
      const baseline = readVisitBaseline();
      if (!baseline) {
        writeVisitBaseline(next);
        return;
      }
      const computed = computeVisitDigest(baseline, { ...next, now, tokensPrev24h, energyPrev24hKwh });
      if (digestHasChanges(computed)) setDigest(computed);
      else writeVisitBaseline(next);
    });
    return () => {
      cancelled = true;
    };
  }, [sparks, serverAlerts]);

  const dismiss = () => {
    setDigest(null);
    if (pendingBaseline.current) writeVisitBaseline(pendingBaseline.current);
  };

  return { digest, dismiss };
}
