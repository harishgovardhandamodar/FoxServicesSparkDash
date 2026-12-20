import { afterEach, describe, expect, it } from "vitest";
import {
  HOUR_CYCLE_STORAGE_KEY,
  applyHourCyclePreference,
  formatClockTime,
  readHourCyclePreference,
  resolveHourCycle,
  storeHourCyclePreference,
} from "./dateFormat";

describe("hour-cycle preference", () => {
  afterEach(() => localStorage.clear());

  it("defaults to 24-hour and rejects unknown stored values", () => {
    expect(readHourCyclePreference()).toBe("h23");
    localStorage.setItem(HOUR_CYCLE_STORAGE_KEY, "h25");
    expect(readHourCyclePreference()).toBe("h23");
  });

  it("round-trips stored preferences", () => {
    storeHourCyclePreference("h12");
    expect(readHourCyclePreference()).toBe("h12");
    storeHourCyclePreference("auto");
    expect(readHourCyclePreference()).toBe("auto");
  });

  it("explicit preferences win; auto follows the locale", () => {
    expect(resolveHourCycle("h12", "de-DE")).toBe("h12");
    expect(resolveHourCycle("h23", "en-US")).toBe("h23");
    expect(resolveHourCycle("auto", "en-US")).toBe("h12");
    expect(resolveHourCycle("auto", "de-DE")).toBe("h23");
  });

  it("apply stores and announces the choice", () => {
    const seen: string[] = [];
    const onEvent = (e: Event) => seen.push(String((e as CustomEvent).detail));
    window.addEventListener("foxdash:hour-cycle", onEvent);
    try {
      applyHourCyclePreference("h12");
    } finally {
      window.removeEventListener("foxdash:hour-cycle", onEvent);
    }
    expect(localStorage.getItem(HOUR_CYCLE_STORAGE_KEY)).toBe("h12");
    expect(seen).toEqual(["h12"]);
  });

  it("formatClockTime honours the stored preference", () => {
    const at = new Date(Date.UTC(2026, 9, 7, 15, 5));
    storeHourCyclePreference("h23");
    expect(formatClockTime(at, { hour: "2-digit", minute: "2-digit", locale: "en-US", timeZone: "UTC" })).toBe("15:05");
    storeHourCyclePreference("h12");
    expect(formatClockTime(at, { hour: "2-digit", minute: "2-digit", locale: "en-US", timeZone: "UTC" })).toBe("03:05 PM");
  });
});
