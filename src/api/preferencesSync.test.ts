import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PREFS_META_KEY,
  RANGE_STORAGE_KEYS,
  applyRemotePrefs,
  collectLocalPrefs,
  initPreferencesSync,
  readStoredRange,
  storeRange,
} from "./preferencesSync";
import { flush } from "../testing/render";

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("preference sync", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("collects only the syncable local preferences", () => {
    localStorage.setItem("foxdash-theme", "oled");
    localStorage.setItem("foxdash-theme-schedule", "1");
    localStorage.setItem("foxdash-hour-cycle", "h12");
    localStorage.setItem("foxdash.sidebar.hidden", "1");
    localStorage.setItem("foxdash.cost.models", JSON.stringify(["m1", "m2"]));
    localStorage.setItem("foxdash.range.tokens", "30d");
    localStorage.setItem("unrelated.key", "x");

    expect(collectLocalPrefs()).toEqual({
      theme: "oled",
      themeSchedule: true,
      hourCycle: "h12",
      sidebarHidden: true,
      costModels: ["m1", "m2"],
      rangeTokens: "30d",
    });
  });

  it("applies remote prefs locally with live theme/hour-cycle events", () => {
    const themes: string[] = [];
    const cycles: string[] = [];
    const onTheme = (e: Event) => themes.push(String((e as CustomEvent).detail));
    const onCycle = (e: Event) => cycles.push(String((e as CustomEvent).detail));
    window.addEventListener("foxdash:set-theme", onTheme);
    window.addEventListener("foxdash:hour-cycle", onCycle);
    try {
      applyRemotePrefs({ theme: "light", hourCycle: "auto", rangeCost: "14d", sidebarHidden: true });
    } finally {
      window.removeEventListener("foxdash:set-theme", onTheme);
      window.removeEventListener("foxdash:hour-cycle", onCycle);
    }
    expect(localStorage.getItem("foxdash-theme")).toBe("light");
    expect(localStorage.getItem("foxdash-hour-cycle")).toBe("auto");
    expect(localStorage.getItem("foxdash.range.cost")).toBe("14d");
    expect(localStorage.getItem("foxdash.sidebar.hidden")).toBe("1");
    expect(themes).toEqual(["light"]);
    expect(cycles).toEqual(["auto"]);
  });

  it("pulls a newer server copy on init", async () => {
    localStorage.setItem("foxdash-theme", "dark");
    const fetchMock = vi.fn(async () =>
      jsonRes({ prefs: { theme: "white", rangeEnergy: "31d" }, updatedAt: 9000 })
    );
    vi.stubGlobal("fetch", fetchMock);

    const stop = initPreferencesSync();
    await flush();
    stop();

    expect(localStorage.getItem("foxdash-theme")).toBe("white");
    expect(localStorage.getItem("foxdash.range.energy")).toBe("31d");
    expect(JSON.parse(localStorage.getItem(PREFS_META_KEY)!).updatedAt).toBe(9000);
  });

  it("pushes local changes when the server copy is not newer", async () => {
    localStorage.setItem("foxdash-theme", "dark");
    const calls: Array<{ method?: string; body?: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        calls.push({ method: init?.method, body: init?.body ? String(init.body) : undefined });
        if (init?.method === "PUT") return jsonRes({ prefs: { theme: "dark" }, updatedAt: 7000 });
        return jsonRes({ prefs: null, updatedAt: 0 });
      })
    );

    const stop = initPreferencesSync();
    await flush();
    stop();

    const put = calls.find((c) => c.method === "PUT");
    expect(put).toBeDefined();
    expect(JSON.parse(put!.body!).prefs).toEqual({ theme: "dark" });
    expect(JSON.parse(localStorage.getItem(PREFS_META_KEY)!).updatedAt).toBe(7000);
  });

  it("range storage validates against the allowed set", () => {
    storeRange(RANGE_STORAGE_KEYS.rangeTokens, "30d");
    expect(readStoredRange(RANGE_STORAGE_KEYS.rangeTokens, ["7d", "30d"] as const, "7d")).toBe("30d");
    localStorage.setItem(RANGE_STORAGE_KEYS.rangeTokens, "bogus");
    expect(readStoredRange(RANGE_STORAGE_KEYS.rangeTokens, ["7d", "30d"] as const, "7d")).toBe("7d");
  });
});
