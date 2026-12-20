import { apiFetch } from "./client";
import {
  HOUR_CYCLE_STORAGE_KEY,
  applyHourCyclePreference,
  isHourCyclePreference,
  storeHourCyclePreference,
  type HourCyclePreference,
} from "../shared/dateFormat";
import {
  THEME_SCHEDULE_KEY,
  THEME_STORAGE_KEY,
  isThemePreference,
  storeThemePreference,
  storeThemeSchedule,
} from "../shared/theme";

/**
 * Cross-device sync for the handful of per-browser preferences that are
 * already persisted locally (theme + schedule, hour cycle, sidebar, ranges,
 * cost models). localStorage stays the working copy; the server copy
 * (GET/PUT /api/preferences) is merged last-write-wins by timestamp.
 * Harvests every 15 s and on tab hide, so changes made anywhere in this
 * browser eventually push; a newer server copy applies live where the
 * preference has a live-apply path (theme, hour cycle) and on next mount
 * elsewhere (ranges, sidebar via foxdash:prefs-applied, cost models).
 */
export const PREFS_META_KEY = "foxdash.prefs.meta";
export const PREFS_APPLIED_EVENT = "foxdash:prefs-applied";
const HARVEST_MS = 15_000;

export interface SyncedPrefs {
  theme?: string;
  themeSchedule?: boolean;
  hourCycle?: string;
  sidebarHidden?: boolean;
  costModels?: string[];
  rangeTokens?: string;
  rangeCost?: string;
  rangeEnergy?: string;
}

const SIDEBAR_KEY = "foxdash.sidebar.hidden";
const COST_MODELS_KEY = "foxdash.cost.models";
const COST_MODEL_LEGACY_KEY = "foxdash.cost.model";

export const RANGE_STORAGE_KEYS = {
  rangeTokens: "foxdash.range.tokens",
  rangeCost: "foxdash.range.cost",
  rangeEnergy: "foxdash.range.energy",
} as const;

/** Read a persisted range choice, falling back when absent or not allowed. */
export function readStoredRange<T extends string>(storageKey: string, allowed: readonly T[], fallback: T): T {
  try {
    const raw = localStorage.getItem(storageKey);
    if (raw && (allowed as readonly string[]).includes(raw)) return raw as T;
  } catch {
    /* storage unavailable */
  }
  return fallback;
}

export function storeRange(storageKey: string, value: string): void {
  try {
    localStorage.setItem(storageKey, value);
  } catch {
    /* private mode: the choice just does not persist */
  }
}

function readCostModels(): string[] | undefined {
  try {
    const raw = localStorage.getItem(COST_MODELS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const ids = parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
        return ids.length > 0 ? ids : undefined;
      }
    }
    const legacy = localStorage.getItem(COST_MODEL_LEGACY_KEY);
    return legacy ? [legacy] : undefined;
  } catch {
    return undefined;
  }
}

/** Snapshot of the syncable local preferences (only keys actually set). */
export function collectLocalPrefs(): SyncedPrefs {
  const prefs: SyncedPrefs = {};
  try {
    const theme = localStorage.getItem(THEME_STORAGE_KEY);
    if (isThemePreference(theme)) prefs.theme = theme;
    const schedule = localStorage.getItem(THEME_SCHEDULE_KEY);
    if (schedule != null) prefs.themeSchedule = schedule === "1";
    const hourCycle = localStorage.getItem(HOUR_CYCLE_STORAGE_KEY);
    if (isHourCyclePreference(hourCycle)) prefs.hourCycle = hourCycle;
    const sidebar = localStorage.getItem(SIDEBAR_KEY);
    if (sidebar != null) prefs.sidebarHidden = sidebar === "1";
    const costModels = readCostModels();
    if (costModels) prefs.costModels = costModels;
    for (const [key, storageKey] of Object.entries(RANGE_STORAGE_KEYS)) {
      const v = localStorage.getItem(storageKey);
      if (v) prefs[key as keyof typeof RANGE_STORAGE_KEYS] = v;
    }
  } catch {
    /* storage unavailable: nothing to sync */
  }
  return prefs;
}

/** Write remote prefs into localStorage and apply the live ones immediately. */
export function applyRemotePrefs(prefs: SyncedPrefs): void {
  try {
    if (typeof prefs.theme === "string" && isThemePreference(prefs.theme)) {
      storeThemePreference(prefs.theme);
      window.dispatchEvent(new CustomEvent("foxdash:set-theme", { detail: prefs.theme }));
    }
    if (typeof prefs.themeSchedule === "boolean") {
      storeThemeSchedule(prefs.themeSchedule);
      window.dispatchEvent(new CustomEvent("foxdash:theme-schedule", { detail: prefs.themeSchedule }));
    }
    if (isHourCyclePreference(prefs.hourCycle)) {
      storeHourCyclePreference(prefs.hourCycle);
      window.dispatchEvent(new CustomEvent("foxdash:hour-cycle", { detail: prefs.hourCycle as HourCyclePreference }));
    }
    if (typeof prefs.sidebarHidden === "boolean") {
      localStorage.setItem(SIDEBAR_KEY, prefs.sidebarHidden ? "1" : "0");
    }
    if (Array.isArray(prefs.costModels)) {
      const ids = prefs.costModels.filter((x): x is string => typeof x === "string").slice(0, 4);
      localStorage.setItem(COST_MODELS_KEY, JSON.stringify(ids));
      if (ids[0]) localStorage.setItem(COST_MODEL_LEGACY_KEY, ids[0]);
    }
    for (const [key, storageKey] of Object.entries(RANGE_STORAGE_KEYS)) {
      const v = prefs[key as keyof typeof RANGE_STORAGE_KEYS];
      if (typeof v === "string" && v) localStorage.setItem(storageKey, v);
    }
  } catch {
    /* storage unavailable: live-apply above still ran where it could */
  }
  window.dispatchEvent(new CustomEvent(PREFS_APPLIED_EVENT, { detail: prefs }));
}

interface PrefsMeta {
  updatedAt: number;
  snapshot: string;
}

function readMeta(): PrefsMeta {
  try {
    const raw = localStorage.getItem(PREFS_META_KEY);
    const parsed = raw ? (JSON.parse(raw) as PrefsMeta) : null;
    return { updatedAt: Number.isFinite(parsed?.updatedAt) ? Number(parsed!.updatedAt) : 0, snapshot: String(parsed?.snapshot ?? "") };
  } catch {
    return { updatedAt: 0, snapshot: "" };
  }
}

function writeMeta(meta: PrefsMeta): void {
  try {
    localStorage.setItem(PREFS_META_KEY, JSON.stringify(meta));
  } catch {
    /* ignore */
  }
}

interface PreferencesResponse {
  prefs: SyncedPrefs | null;
  updatedAt: number;
}

/**
 * Start syncing: pull once now, then harvest on an interval and whenever the
 * tab hides. Returns a cleanup function. Safe to call when the server is
 * unreachable or predates the endpoint — sync just stays dormant.
 */
export function initPreferencesSync(): () => void {
  let stopped = false;

  const harvest = async () => {
    if (stopped) return;
    let remote: PreferencesResponse;
    try {
      remote = await apiFetch<PreferencesResponse>("/api/preferences");
    } catch {
      return;
    }
    if (stopped) return;
    let meta = readMeta();
    if (remote.prefs && remote.updatedAt > meta.updatedAt) {
      applyRemotePrefs(remote.prefs);
      meta = { updatedAt: remote.updatedAt, snapshot: JSON.stringify(collectLocalPrefs()) };
      writeMeta(meta);
      return;
    }
    const collected = collectLocalPrefs();
    const snapshot = JSON.stringify(collected);
    if (snapshot === meta.snapshot || Object.keys(collected).length === 0) return;
    const updatedAt = Math.max(Date.now(), meta.updatedAt + 1);
    try {
      const saved = await apiFetch<PreferencesResponse>("/api/preferences", {
        method: "PUT",
        body: JSON.stringify({ prefs: collected, updatedAt }),
      });
      writeMeta({ updatedAt: saved.updatedAt, snapshot });
    } catch {
      /* stale (409) or offline: the next harvest reconciles */
    }
  };

  void harvest();
  const timer = window.setInterval(() => {
    if (!document.hidden) void harvest();
  }, HARVEST_MS);
  const onVisibility = () => {
    if (document.visibilityState === "hidden") void harvest();
  };
  document.addEventListener("visibilitychange", onVisibility);

  return () => {
    stopped = true;
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}
