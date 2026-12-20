import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch, fetchGpuClock, fetchSettings, fetchSparks, updateSettings } from "../api/client";
import type { GpuClockStatus, Settings } from "../api/types";
import { SettingsDialog } from "./SettingsDialog";
import { reloadPage } from "../shared/reloadPage";
import { cleanupRenders, flush, render } from "../testing/render";

vi.mock("../api/client", () => ({
  fetchSettings: vi.fn(),
  updateSettings: vi.fn(),
  fetchSparks: vi.fn(),
  fetchGpuClock: vi.fn(),
  setFleetGpuClock: vi.fn(),
  resetFleetGpuClock: vi.fn(),
  apiFetch: vi.fn(),
}));
vi.mock("../shared/reloadPage", () => ({ reloadPage: vi.fn() }));

const SETTINGS = {
  pollIntervalMs: 2000,
  defaultLlmPort: 8000,
  autoHideOffline: false,
  hideWorkers: false,
  temperatureUnit: "celsius",
  benchDebugTraces: false,
  density: "compact",
  showFleetEnergy: false,
  showFleetExceptions: false,
  showOverviewSearch: false,
  showLlmTokenTotals: false,
  benchShareImage: true,
  timeZone: "",
  energyPricePerKwh: null,
  energyCurrency: "$",
  showVramBreakdown: true,
  prometheusExport: false,
  intelVramSudo: false,
  mqttEnabled: false,
  mqttUrl: "",
  mqttUsername: "",
  mqttTopicPrefix: "foxdash",
  mqttDiscovery: false,
  mqttDiscoveryPrefix: "homeassistant",
  occupancyMaxAgeMs: 12 * 60 * 60 * 1000,
  healthTempWarnC: 85,
  healthTempCriticalC: 90,
} as unknown as Settings;

const READY: GpuClockStatus = {
  supported: true,
  hwMaxMHz: 3003,
  capMHz: 2100,
  sudo: "yes",
  persistKind: "unit",
  service: { installed: false, clocks: null, enabled: null, active: null },
  cron: { installed: false, clocks: null, failed: false },
};

const SUMMARY = {
  sparksAdd: ["brand-new"],
  sparksUpdate: ["existing"],
  settingsKeys: 3,
  alertRules: 2,
  alertChannelsSkipped: 1,
};

const settle = async () => {
  for (let i = 0; i < 6; i += 1) await flush();
};

describe("SettingsDialog configuration backup", () => {
  beforeEach(() => {
    vi.mocked(fetchSettings).mockReset().mockResolvedValue(SETTINGS);
    vi.mocked(updateSettings).mockReset().mockResolvedValue(SETTINGS);
    vi.mocked(fetchSparks).mockReset().mockResolvedValue({ sparks: [] } as never);
    vi.mocked(fetchGpuClock).mockReset().mockResolvedValue(READY);
    vi.mocked(apiFetch).mockReset();
    vi.mocked(reloadPage).mockClear();
  });
  afterEach(() => cleanupRenders());

  it("downloads the exported bundle as JSON", async () => {
    vi.mocked(apiFetch).mockResolvedValue({ format: "foxdash-config", version: 1, settings: {}, sparks: [] });
    const createObjectURL = vi.fn(() => "blob:fake");
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const { container } = render(<SettingsDialog open onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();

    const download = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Download bundle")!;
    act(() => download.click());
    await settle();

    expect(apiFetch).toHaveBeenCalledWith("/api/config/export");
    expect(createObjectURL).toHaveBeenCalledOnce();
  });

  it("previews an imported file and applies it on confirm", async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === "/api/config/import/preview") return { summary: SUMMARY };
      if (path === "/api/config/import") return { summary: SUMMARY, result: { settingsApplied: true } };
      throw new Error(`unexpected ${path}`);
    });
    const { container } = render(<SettingsDialog open onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();

    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File([JSON.stringify({ format: "foxdash-config", version: 1, settings: {}, sparks: [] })], "bundle.json", { type: "application/json" });
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    act(() => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();

    expect(container.textContent).toContain("Import preview");
    expect(container.textContent).toContain("brand-new");
    expect(container.textContent).toContain("existing");
    expect(container.textContent).toContain("Alert channels are not imported");

    const confirm = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Confirm import")!;
    act(() => confirm.click());
    await settle();
    expect(apiFetch).toHaveBeenCalledWith("/api/config/import", expect.objectContaining({ method: "POST" }));
    expect(reloadPage).toHaveBeenCalledOnce();
  });

  it("reports an unreadable file without calling the API", async () => {
    const { container } = render(<SettingsDialog open onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["not json"], "bundle.json", { type: "application/json" });
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    act(() => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    expect(container.textContent).toContain("That file is not a readable config bundle.");
    expect(apiFetch).not.toHaveBeenCalled();
  });
});

describe("SettingsDialog retention preview", () => {
  beforeEach(() => {
    vi.mocked(fetchSettings).mockReset().mockResolvedValue(SETTINGS);
    vi.mocked(updateSettings).mockReset().mockResolvedValue(SETTINGS);
    vi.mocked(fetchSparks).mockReset().mockResolvedValue({ sparks: [] } as never);
    vi.mocked(fetchGpuClock).mockReset().mockResolvedValue(READY);
    vi.mocked(apiFetch).mockReset().mockResolvedValue({
      tokens: { days: 7, hours: 24, dailyKept: 7, dailyRemoved: 3, hourlyKept: 24, hourlyRemoved: 5 },
      events: { max: 100, current: 150, removed: 50 },
      current: { tokenRetentionDays: 35, tokenRetentionHours: 72, eventsRetentionCount: 2000 },
    });
  });
  afterEach(() => cleanupRenders());

  it("previews pruning for the edited retention values without saving", async () => {
    const { container } = render(<SettingsDialog open onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();

    const days = container.querySelector<HTMLInputElement>('input[aria-label="Token history (days)"]')!;
    expect(days.value).toBe("35");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(days, "7");
      days.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();

    const preview = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Preview pruning")!;
    act(() => preview.click());
    await settle();

    expect(apiFetch).toHaveBeenCalledWith(
      "/api/retention/preview",
      expect.objectContaining({ method: "POST" })
    );
    const lastCall = vi.mocked(apiFetch).mock.calls.at(-1);
    expect(lastCall).toBeDefined();
    const body = JSON.parse(String(lastCall![1]!.body));
    expect(body.tokenRetentionDays).toBe(7);
    expect(container.textContent).toContain("Token buckets: 8 would be removed (31 kept)");
    expect(container.textContent).toContain("Activity events: 50 would be removed (100 kept)");
    // Preview alone never saves.
    expect(updateSettings).not.toHaveBeenCalled();
  });
});
