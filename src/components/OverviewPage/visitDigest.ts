import { useEffect, useRef, useState } from "react";
import { fetchLlmTokenTotals } from "../../api/llmTokenClient";
import { fetchFleetEnergy } from "../../api/client";
import type { AlertInstance, SparkSnapshot } from "../../api/types";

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

export function computeVisitDigest(baseline: VisitBaseline, current: Omit<VisitBaseline, "savedAt"> & { now: number }): VisitDigest {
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
  return { newAlertLabels, resolvedAlertLabels, cameOnline, wentOffline, tokenDelta, energyDeltaKwh };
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
    void Promise.all([fetchTokensToday(), fetchEnergy24h()]).then(([tokensToday, energy24hKwh]) => {
      if (cancelled) return;
      const now = Date.now();
      const next: VisitBaseline = { savedAt: now, online, alerts, tokensToday, energy24hKwh };
      pendingBaseline.current = next;
      const baseline = readVisitBaseline();
      if (!baseline) {
        writeVisitBaseline(next);
        return;
      }
      const computed = computeVisitDigest(baseline, { ...next, now });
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
