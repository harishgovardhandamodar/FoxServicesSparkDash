/**
 * Theme preference handling shared by the sidebar switcher, Settings and the
 * first-paint inline script (which mirrors the same rules in index.html).
 *
 * Manual themes stay exactly as before. "auto" follows the operating system's
 * prefers-color-scheme, or — when the optional schedule is on — picks light
 * during local daytime (07:00–19:00) and dark otherwise.
 */
export type ManualTheme = "white" | "light" | "dark" | "oled";
export type ThemePreference = ManualTheme | "auto";

export const THEME_STORAGE_KEY = "foxdash-theme";
export const THEME_SCHEDULE_KEY = "foxdash-theme-schedule";

export const MANUAL_THEMES: readonly ManualTheme[] = ["white", "light", "dark", "oled"];
export const THEME_PREFERENCES: readonly ThemePreference[] = [...MANUAL_THEMES, "auto"];

export function isManualTheme(value: unknown): value is ManualTheme {
  return typeof value === "string" && MANUAL_THEMES.includes(value as ManualTheme);
}

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "auto" || isManualTheme(value);
}

/** True when the browser reports a dark colour scheme (dark default without matchMedia). */
export function systemPrefersDark(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    return mq ? mq.matches : true;
  } catch {
    return true;
  }
}

/** Local-time schedule: light from 07:00 up to (not including) 19:00, dark otherwise. */
export function scheduledTheme(now: Date = new Date()): "light" | "dark" {
  const hour = now.getHours();
  return hour >= 7 && hour < 19 ? "light" : "dark";
}

export function resolveTheme(
  preference: ThemePreference,
  options: { systemDark?: boolean; schedule?: boolean; now?: Date } = {}
): ManualTheme {
  if (preference !== "auto") return preference;
  if (options.schedule) return scheduledTheme(options.now);
  const dark = options.systemDark ?? systemPrefersDark();
  return dark ? "dark" : "light";
}

/** --color-base per manual theme (src/index.css), for the theme-color meta. */
export const THEME_BASE_COLORS: Record<ManualTheme, string> = {
  white: "#f3f4f6",
  light: "#dce0e7",
  dark: "#0a0c0f",
  oled: "#000000",
};

export function themeColorFor(theme: ManualTheme): string {
  return THEME_BASE_COLORS[theme];
}

export function readThemePreference(): ThemePreference {
  if (typeof window === "undefined") return "dark";
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (isThemePreference(stored)) return stored;
  } catch {
    /* storage blocked (private mode): use the default */
  }
  return "dark";
}

export function readThemeSchedule(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return localStorage.getItem(THEME_SCHEDULE_KEY) === "1";
  } catch {
    return false;
  }
}

export function storeThemePreference(preference: ThemePreference): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    /* storage blocked: the theme still applies for this session */
  }
}

export function storeThemeSchedule(enabled: boolean): void {
  try {
    localStorage.setItem(THEME_SCHEDULE_KEY, enabled ? "1" : "0");
  } catch {
    /* ignore */
  }
}
