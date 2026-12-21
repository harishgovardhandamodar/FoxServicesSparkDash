import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityEvent } from "../../api/types";
import { setLocale } from "../../i18n";
import { makeSpark } from "../../testing/fixtures";
import { flush, render } from "../../testing/render";
import { ActivityFeed } from "./ActivityFeed";
import { FleetAlertStrip, deriveAlerts } from "./FleetAlertStrip";

vi.mock("../../api/client", () => ({ fetchEvents: vi.fn() }));
import { fetchEvents } from "../../api/client";

const now = new Date("2026-10-31T12:00:00Z").getTime();

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(now);
  vi.clearAllMocks();
  await setLocale("en");
});

afterEach(async () => {
  await act(async () => setLocale("en"));
  vi.useRealTimers();
});

describe("Overview activity and alerts localization", () => {
  it("localizes activity chrome and time while preserving event messages, names and polling", async () => {
    const event: ActivityEvent = {
      id: 1, ts: now - 120_000, type: "gpu.throttle.thermal", severity: "warn",
      sparkId: "alpha", sparkName: "Raw host", message: "Raw host: original event <details>",
    };
    vi.mocked(fetchEvents).mockResolvedValue([event]);
    const onSelect = vi.fn();
    const { container } = render(<ActivityFeed onSelectSpark={onSelect} onViewAll={() => {}} />);
    await flush();
    expect(container.querySelector("time")?.textContent).toBe("2m");

    expect(container.textContent).toContain(event.message);
    act(() => container.querySelector<HTMLAnchorElement>('a[href="/spark/alpha"]')!.click());
    expect(onSelect).toHaveBeenCalledWith("alpha");

    await act(async () => setLocale("en"));
    expect(container.querySelector("time")?.textContent).toBe("2m");
    expect(container.textContent).toContain(event.message);
    expect(fetchEvents).toHaveBeenCalledOnce();
  });

  it("translates locally derived alert text without changing rules, raw diagnostics, temperature or active duration", async () => {
    const spark = makeSpark("alpha");
    spark.metrics.gpu!.temperature = 88;
    spark.metrics.gpu!.throttle = { active: true, reason: "thermal", thermal: true, hwSlowdown: false, powerCap: false, detail: "HW thermal slowdown <raw>", smClockMHz: 1200, smClockMaxMHz: 3000, smClockPct: 40 };
    const original = deriveAlerts([spark], "fahrenheit");
    const onSelect = vi.fn();
    const { container } = render(<FleetAlertStrip sparks={[spark]} temperatureUnit="fahrenheit" onSelect={onSelect} />);
    act(() => vi.advanceTimersByTime(120_000));
    act(() => container.querySelector<HTMLButtonElement>("button")!.click());
    expect(onSelect).toHaveBeenCalledWith("alpha");
    expect(deriveAlerts([spark], "fahrenheit")).toEqual(original);
    await act(async () => setLocale("en"));
    expect(container.textContent).toContain("HW thermal slowdown <raw> · GPU at 190°F · SM clock 1.2 GHz (40% of max)");
    expect(container.textContent).toContain("2m active");
  });
});
