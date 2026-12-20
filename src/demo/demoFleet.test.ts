import { describe, expect, it } from "vitest";
import {
  DEMO_NAS_ID,
  DEMO_SPARK_ID,
  demoEnergyHistory,
  demoFleetEnergy,
  demoGpuHistory,
  demoSparksAt,
  demoTokenHistory,
  isDemoPath,
} from "./demoFleet";

describe("demo fleet", () => {
  it("is deterministic per tick and varies over time", () => {
    const a = demoSparksAt(10);
    const b = demoSparksAt(10);
    expect(a).toEqual(b);
    const later = demoSparksAt(11);
    const tokA = a[0].metrics.llm![0].generationTps;
    const tokB = later[0].metrics.llm![0].generationTps;
    expect(tokA).not.toBe(tokB);
  });

  it("includes spark, mac, nas and an offline host", () => {
    const fleet = demoSparksAt(0);
    expect(fleet.map((s) => s.id)).toEqual([DEMO_SPARK_ID, "demo-mac", DEMO_NAS_ID, "demo-host"]);
    expect(fleet.map((s) => s.kind)).toEqual(["spark", "mac", "nas", "host"]);
    expect(fleet[3].online).toBe(false);
    expect(fleet[0].metrics.llm![0].modelId).toBe("qwen3-32b");
  });

  it("seeds token, energy and GPU histories in the shapes the pages consume", () => {
    const now = Date.UTC(2026, 11, 20, 12);
    const tokens = demoTokenHistory(now);
    expect(tokens.day).toHaveLength(35);
    expect(tokens.hour).toHaveLength(72);
    expect(tokens.day[0].promptTokens).toBeGreaterThan(0);

    const energy = demoEnergyHistory(now);
    expect(energy.hourly.length).toBe(31 * 24);
    expect(energy.hourly[0].nodeWh[DEMO_SPARK_ID]).toBeGreaterThan(0);

    const fleet = demoFleetEnergy(now);
    expect(fleet.energy24hKwh).toBeGreaterThan(0);
    expect(fleet.whPerOutputToken24h).toBeGreaterThan(0);

    const gpu = demoGpuHistory(24 * 3_600_000, now);
    expect(gpu.t.length).toBe(gpu.c.length);
    expect(gpu.c[0]).toBeGreaterThan(40);
  });

  it("recognizes only the exact /demo path", () => {
    expect(isDemoPath("/demo")).toBe(true);
    expect(isDemoPath("/demo/")).toBe(false);
    expect(isDemoPath("/tokens")).toBe(false);
  });
});
