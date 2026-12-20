import { useEffect, useMemo, useState } from "react";
import type { AlertInstance } from "../api/types";
import { initialActiveId } from "../constants";
import { DEMO_NAS_ID, DEMO_SPARK_ID, demoSparksAt } from "../demo/demoFleet";

const DEMO_ALERTS: AlertInstance[] = [
  {
    key: `${DEMO_SPARK_ID}:thermal`,
    ruleId: "thermal",
    ruleName: "GPU temperature",
    unitId: DEMO_SPARK_ID,
    unitName: "DGX Spark",
    severity: "warning",
    state: "firing",
    label: "GPU is running hot",
    summary: "76°C (warns at 85°C, critical at 90°C).",
    startsAt: Date.now() - 3_600_000,
    firingAt: Date.now() - 3_000_000,
  },
  {
    key: `${DEMO_NAS_ID}:disk`,
    ruleId: "disk",
    ruleName: "Storage",
    unitId: DEMO_NAS_ID,
    unitName: "Synology NAS",
    severity: "critical",
    state: "pending",
    label: "storage is at or above 90%",
    summary: "/volume1 at 94%",
    startsAt: Date.now() - 600_000,
    firingAt: null,
  },
];

/**
 * Demo-mode stand-in for useSnapshot: a deterministic synthetic fleet that
 * ticks every 2 s. When disabled it returns an inert empty snapshot and
 * never starts a timer, so DashboardApp can call both hooks unconditionally.
 */
export function useDemoSnapshot(enabled: boolean) {
  const [tick, setTick] = useState(0);
  const [activeId, setActiveId] = useState<string | null>(initialActiveId);
  const [lastValidSnapshotAt, setLastValidSnapshotAt] = useState<number | null>(null);

  useEffect(() => {
    if (!enabled) return;
    setLastValidSnapshotAt(Date.now());
    const id = window.setInterval(() => {
      setTick((t) => t + 1);
      setLastValidSnapshotAt(Date.now());
    }, 2000);
    return () => window.clearInterval(id);
  }, [enabled]);

  const sparks = useMemo(() => (enabled ? demoSparksAt(tick) : []), [enabled, tick]);

  return {
    sparks,
    connected: enabled,
    activeId,
    setActiveId,
    activeSpark: sparks.find((s) => s.id === activeId) ?? null,
    lastValidSnapshotAt: enabled ? lastValidSnapshotAt : null,
    snapshotGeneratedAt: enabled ? lastValidSnapshotAt : null,
    snapshotError: null as string | null,
    refreshInterval: enabled ? 2000 : null,
    serverAlerts: enabled ? DEMO_ALERTS : null,
    browserOnline: true,
    nextRetryAt: null as number | null,
  };
}
