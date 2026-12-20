import { useEffect, useState } from "react";

/**
 * Local 12/24-hour clock preference, independent of the configured
 * (server) time zone. Dates themselves keep following the UI language;
 * this only chooses the hour cycle where a time of day is shown.
 * The default is 24-hour, matching the dashboard's previous behaviour;
 * "auto" follows the locale the browser resolved for the UI language.
 */
export type HourCyclePreference = "auto" | "h23" | "h12";
export type ResolvedHourCycle = "h12" | "h23";

export const HOUR_CYCLE_STORAGE_KEY = "foxdash-hour-cycle";
export const HOUR_CYCLE_EVENT = "foxdash:hour-cycle";

export function isHourCyclePreference(value: unknown): value is HourCyclePreference {
  return value === "auto" || value === "h23" || value === "h12";
}

export function readHourCyclePreference(): HourCyclePreference {
  if (typeof window === "undefined") return "h23";
  try {
    const stored = localStorage.getItem(HOUR_CYCLE_STORAGE_KEY);
    if (isHourCyclePreference(stored)) return stored;
  } catch {
    /* storage blocked (private mode): fall through to the default */
  }
  return "h23";
}

export function storeHourCyclePreference(preference: HourCyclePreference): void {
  try {
    localStorage.setItem(HOUR_CYCLE_STORAGE_KEY, preference);
  } catch {
    /* storage blocked: the choice still applies for this session via the event */
  }
}

/** Store + announce a new preference so mounted clocks can re-render. */
export function applyHourCyclePreference(preference: HourCyclePreference): void {
  storeHourCyclePreference(preference);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(HOUR_CYCLE_EVENT, { detail: preference }));
  }
}

export function resolveHourCycle(
  preference: HourCyclePreference = readHourCyclePreference(),
  locale?: string
): ResolvedHourCycle {
  if (preference === "h12" || preference === "h23") return preference;
  try {
    const cycle = new Intl.DateTimeFormat(locale).resolvedOptions().hourCycle;
    if (cycle) return cycle.startsWith("h1") ? "h12" : "h23";
    // Older ICU builds omit hourCycle from resolvedOptions: a PM sample
    // carries a dayPeriod part only under a 12-hour cycle.
    const probe = new Intl.DateTimeFormat(locale, { hour: "numeric" }).formatToParts(
      new Date(Date.UTC(2026, 0, 1, 15))
    );
    return probe.some((p) => p.type === "dayPeriod") ? "h12" : "h23";
  } catch {
    /* unknown locale: keep the dashboard default below */
  }
  return "h23";
}

/** Intl options with the preferred hour cycle applied. */
export function withHourCycle(
  opts: Intl.DateTimeFormatOptions,
  preference?: HourCyclePreference,
  locale?: string
): Intl.DateTimeFormatOptions {
  return { ...opts, hourCycle: resolveHourCycle(preference, locale) };
}

export function formatClockTime(
  value: Date | number,
  opts: { timeZone?: string; locale?: string; hour?: "numeric" | "2-digit"; minute?: "2-digit"; second?: "2-digit" } = {}
): string {
  const { locale, ...rest } = opts;
  return new Date(value).toLocaleTimeString(locale ? [locale] : [], {
    ...rest,
    hourCycle: resolveHourCycle(undefined, locale),
  });
}

/** React state that follows preference changes from Settings or other windows. */
export function useHourCyclePreference(): HourCyclePreference {
  const [preference, setPreference] = useState<HourCyclePreference>(readHourCyclePreference);
  useEffect(() => {
    const onEvent = (e: Event) => {
      const next = (e as CustomEvent<HourCyclePreference>).detail;
      setPreference(isHourCyclePreference(next) ? next : readHourCyclePreference());
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === HOUR_CYCLE_STORAGE_KEY && isHourCyclePreference(e.newValue)) {
        setPreference(e.newValue);
      }
    };
    window.addEventListener(HOUR_CYCLE_EVENT, onEvent);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(HOUR_CYCLE_EVENT, onEvent);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  return preference;
}
