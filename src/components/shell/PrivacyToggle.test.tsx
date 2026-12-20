import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyPrivacyMode, readPrivacyMode } from "../../shared/privacy";
import { flush, render } from "../../testing/render";
import { PrivacyToggle } from "./PrivacyToggle";

describe("PrivacyToggle", () => {
  beforeEach(() => {
    applyPrivacyMode(false);
  });
  afterEach(() => {
    applyPrivacyMode(false);
    localStorage.clear();
  });

  it("toggles privacy mode on button click and persists it", async () => {
    const { container } = render(<PrivacyToggle />);
    const btn = container.querySelector<HTMLButtonElement>("button")!;
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    expect(readPrivacyMode()).toBe(false);

    await act(async () => {
      btn.click();
      await Promise.resolve();
    });
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(readPrivacyMode()).toBe(true);
    expect(localStorage.getItem("foxdash.privacyMode")).toBe("1");

    await act(async () => {
      btn.click();
      await Promise.resolve();
    });
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    expect(readPrivacyMode()).toBe(false);
    await flush();
  });

  it("starts pressed when privacy mode is already stored on", () => {
    applyPrivacyMode(true);
    const { container } = render(<PrivacyToggle />);
    expect(container.querySelector("button")!.getAttribute("aria-pressed")).toBe("true");
  });
});
