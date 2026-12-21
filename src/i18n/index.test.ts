import { afterEach, describe, expect, it, vi } from "vitest";
import { detectLocale, i18n, LOCALE_STORAGE_KEY, normalizeLocale, setLocale } from "./index";

afterEach(async () => {
  vi.restoreAllMocks();
  await setLocale("en");
  localStorage.clear();
});

describe("language preference", () => {
  it("recognizes English tags and rejects everything else", () => {
    for (const tag of ["en", "en-GB", "en_US", "EN"]) expect(normalizeLocale(tag)).toBe("en");
    for (const tag of ["fr", "fr-FR", "de", "", null, undefined]) expect(normalizeLocale(tag)).toBeNull();
  });

  it("prefers a saved English preference and falls back to English for anything else", () => {
    vi.spyOn(navigator, "language", "get").mockReturnValue("fr-FR");
    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    expect(detectLocale()).toBe("en");
    localStorage.setItem(LOCALE_STORAGE_KEY, "fr-FR");
    expect(detectLocale()).toBe("en");
    localStorage.setItem(LOCALE_STORAGE_KEY, "unknown");
    expect(detectLocale()).toBe("en");
  });

  it("switches immediately, updates HTML, and survives preference reads", async () => {
    await setLocale("en");
    expect(i18n.resolvedLanguage).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("en");
    expect(detectLocale()).toBe("en");
  });

  it("keeps switching when storage access throws", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    await expect(setLocale("en")).resolves.toBeUndefined();
    expect(document.documentElement.lang).toBe("en");
    expect(() => detectLocale()).not.toThrow();
  });
});

describe("English source and plain i18next formatting", () => {
  it("formats interpolations and plurals from the English catalog", async () => {
    i18n.addResourceBundle("en", "fixture", { greeting: "Hello, {{name}}", items_one: "{{count}} item", items_other: "{{count}} items" });
    try {
      await setLocale("en");
      expect(i18n.t("fixture:greeting", { name: "GPU <1>" })).toBe("Hello, GPU <1>");
      expect(i18n.t("fixture:items", { count: 1 })).toBe("1 item");
      expect(i18n.t("fixture:items", { count: 2 })).toBe("2 items");
    } finally {
      i18n.removeResourceBundle("en", "fixture");
    }
  });
});
