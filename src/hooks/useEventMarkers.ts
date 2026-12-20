import { useEffect, useState } from "react";
import { fetchEvents } from "../api/client";
import type { ActivityEvent } from "../api/types";

/** Normalized activity events that can be drawn as chart markers. */
export interface EventMarkerSource {
  id: number;
  ts: number;
  kind: "bench" | "alert" | "maintenance" | "deploy";
  message: string;
  sparkId: string | null;
  sparkName: string | null;
}

function markerKind(e: ActivityEvent): EventMarkerSource["kind"] | null {
  if (e.type.startsWith("bench.") && /(finished|completed)/i.test(e.type)) return "bench";
  if (e.type === "hermes.update.success") return "deploy";
  if (e.type === "api.mutation") {
    const path = (e.data as { path?: unknown } | undefined)?.path;
    return typeof path === "string" && path.includes("/maintenance") ? "maintenance" : null;
  }
  if (e.type.startsWith("health.") || e.type === "spark.offline") return "alert";
  return null;
}

export function toEventMarkers(events: readonly ActivityEvent[]): EventMarkerSource[] {
  const out: EventMarkerSource[] = [];
  for (const e of events) {
    const kind = markerKind(e);
    if (!kind) continue;
    out.push({ id: e.id, ts: e.ts, kind, message: e.message, sparkId: e.sparkId ?? null, sparkName: e.sparkName ?? null });
  }
  return out;
}

let cached: { at: number; markers: EventMarkerSource[] } | null = null;
let inflight: Promise<EventMarkerSource[]> | null = null;
const TTL_MS = 60_000;

/**
 * Recent marker-worthy events for chart overlays, shared across pages with a
 * short module cache so navigating between charts does not refetch storms.
 * Failures resolve to no markers (charts simply draw without dots).
 */
export function useEventMarkers(): EventMarkerSource[] {
  const [markers, setMarkers] = useState<EventMarkerSource[]>(() => (cached && Date.now() - cached.at < TTL_MS ? cached.markers : []));

  useEffect(() => {
    let cancelled = false;
    if (cached && Date.now() - cached.at < TTL_MS) {
      setMarkers(cached.markers);
      return;
    }
    inflight ??= (async () => {
      try {
        const events = await fetchEvents({ limit: 500 });
        const mapped = toEventMarkers(events);
        cached = { at: Date.now(), markers: mapped };
        return mapped;
      } catch {
        return [] as EventMarkerSource[];
      } finally {
        inflight = null;
      }
    })();
    void inflight.then((mapped) => {
      if (!cancelled) setMarkers(mapped);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return markers;
}

/** Test helper: drop the module cache so the next mount refetches. */
export function resetEventMarkersCacheForTests(): void {
  cached = null;
  inflight = null;
}
