import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeSwitch } from "../ThemeSwitch";
import { setLocale } from "../../i18n";
import { render } from "../../testing/render";
import { CommandPalette } from "./CommandPalette";

beforeEach(async () => {
  localStorage.clear();
  await setLocale("en");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await act(async () => setLocale("en"));
  localStorage.clear();
});

describe("shared shell i18n", () => {
  it("keeps a valid keyboard selection when localized search results shrink", async () => {
    const run = vi.fn();
    const original = [
      { id: "one", group: "Go to", label: "Page one", run },
      { id: "two", group: "Go to", label: "Page two", run: vi.fn() },
    ];
    const { root } = render(<CommandPalette open onClose={() => {}} commands={original} />);
    const input = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Page");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    act(() => root.render(<CommandPalette open onClose={() => {}} commands={[original[0], { ...original[1], label: "Other entry" }]} />));
    expect(input.value).toBe("Page");
    expect(document.querySelector('[role="option"][aria-selected="true"]')?.id).toBe(input.getAttribute("aria-activedescendant"));
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(run).toHaveBeenCalledOnce();
  });

  it("auto follows system colour-scheme changes and cycles back to a manual theme", () => {
    localStorage.setItem("foxdash-theme", "auto");
    let onSystemChange: ((event: { matches: boolean }) => void) | null = null;
    const media = {
      matches: false,
      media: "(prefers-color-scheme: dark)",
      addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => {
        onSystemChange = listener;
      },
      removeEventListener: () => {
        onSystemChange = null;
      },
    };
    const original = Object.getOwnPropertyDescriptor(window, "matchMedia");
    Object.defineProperty(window, "matchMedia", { configurable: true, value: () => media });
    try {
      const { container } = render(<ThemeSwitch />);
      const button = container.querySelector<HTMLButtonElement>("button")!;
      // System says light: Auto resolves to light but the stored preference stays "auto".
      expect(document.documentElement.getAttribute("data-theme")).toBe("light");
      expect(document.querySelector('meta[name="theme-color"]')?.getAttribute("content")).toBe("#dce0e7");
      expect(localStorage.getItem("foxdash-theme")).toBe("auto");
      expect(button.getAttribute("title")).toBe("Theme: Auto (light)");

      act(() => onSystemChange?.({ matches: true }));
      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
      expect(document.querySelector('meta[name="theme-color"]')?.getAttribute("content")).toBe("#0a0c0f");
      expect(button.getAttribute("title")).toBe("Theme: Auto (dark)");

      // Cycling past Auto wraps to the first manual theme.
      act(() => button.click());
      expect(document.documentElement.getAttribute("data-theme")).toBe("white");
      expect(document.querySelector('meta[name="theme-color"]')?.getAttribute("content")).toBe("#f3f4f6");
      expect(localStorage.getItem("foxdash-theme")).toBe("white");
      expect(button.getAttribute("title")).toBe("Theme: white");
    } finally {
      if (original) Object.defineProperty(window, "matchMedia", original);
      else Reflect.deleteProperty(window, "matchMedia");
    }
  });
});
