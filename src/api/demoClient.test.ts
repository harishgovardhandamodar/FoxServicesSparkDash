import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchEnergyHistory, fetchFleetEnergy, fetchTokenHistory, getGpuHistory } from "./client";

describe("demo client branches", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/demo");
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("network must not be called in demo");
    }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  it("serves token history without the network", async () => {
    const history = await fetchTokenHistory();
    expect(history.day.length).toBe(35);
    expect(history.day[0].modelId).toBe("qwen3-32b");
  });

  it("serves energy history and the fleet summary", async () => {
    const history = await fetchEnergyHistory();
    expect(history.hourly.length).toBe(31 * 24);
    const fleet = await fetchFleetEnergy();
    expect(fleet.energy24hKwh).toBeGreaterThan(0);
  });

  it("serves GPU history for the temps/history charts", async () => {
    const gpu = await getGpuHistory("demo-spark", 24 * 3_600_000);
    expect(gpu.t.length).toBeGreaterThan(10);
    expect(gpu.c.length).toBe(gpu.t.length);
  });
});
