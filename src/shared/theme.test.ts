import { afterEach, describe, expect, it } from "vitest";
import {
  THEME_SCHEDULE_KEY,
  THEME_STORAGE_KEY,
  isThemePreference,
  readThemePreference,
  readThemeSchedule,
  resolveTheme,
  scheduledTheme,
  storeThemePreference,
  storeThemeSchedule,
  themeColorFor,
} from "./theme";

const at = (hour: number) => new Date(2026, 0, 15, hour, 0, 0);

describe("resolveTheme", () => {
  it("passes manual themes through unchanged", () => {
    for (const theme of ["white", "light", "dark", "oled"] as const) {
      expect(resolveTheme(theme, { systemDark: theme === "dark", schedule: true, now: at(12) })).toBe(theme);
    }
  });

  it("auto follows the system colour scheme by default", () => {
    expect(resolveTheme("auto", { systemDark: true })).toBe("dark");
    expect(resolveTheme("auto", { systemDark: false })).toBe("light");
  });

  it("auto with the schedule uses light 07:00-19:00 local time and dark otherwise", () => {
    expect(scheduledTheme(at(6))).toBe("dark");
    expect(scheduledTheme(at(7))).toBe("light");
    expect(scheduledTheme(at(18))).toBe("light");
    expect(scheduledTheme(at(19))).toBe("dark");
    // The schedule wins over the system preference.
    expect(resolveTheme("auto", { systemDark: true, schedule: true, now: at(12) })).toBe("light");
    expect(resolveTheme("auto", { systemDark: false, schedule: true, now: at(23) })).toBe("dark");
  });

  it("maps each manual theme to its base colour for browser chrome", () => {
    expect(themeColorFor("dark")).toBe("#0a0c0f");
    expect(themeColorFor("oled")).toBe("#000000");
    expect(themeColorFor("light")).toBe("#dce0e7");
    expect(themeColorFor("white")).toBe("#f3f4f6");
  });
});

describe("theme preference storage", () => {
  afterEach(() => localStorage.clear());

  it("defaults to dark and rejects unknown stored values", () => {
    expect(readThemePreference()).toBe("dark");
    localStorage.setItem(THEME_STORAGE_KEY, "sepia");
    expect(readThemePreference()).toBe("dark");
    expect(isThemePreference("auto")).toBe(true);
    expect(isThemePreference("sepia")).toBe(false);
    expect(isThemePreference(null)).toBe(false);
  });

  it("round-trips the preference and the schedule flag", () => {
    storeThemePreference("auto");
    storeThemeSchedule(true);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("auto");
    expect(localStorage.getItem(THEME_SCHEDULE_KEY)).toBe("1");
    expect(readThemePreference()).toBe("auto");
    expect(readThemeSchedule()).toBe(true);

    storeThemeSchedule(false);
    expect(readThemeSchedule()).toBe(false);
  });
});
