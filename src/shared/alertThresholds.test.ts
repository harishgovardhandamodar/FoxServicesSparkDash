import { describe, expect, it } from "vitest";
import { effectiveAlertThresholds, sanitizeAlertThresholds } from "./alertThresholds";

describe("sanitizeAlertThresholds", () => {
  it("keeps in-range fields and nulls the rest", () => {
    expect(
      sanitizeAlertThresholds({
        gpuTempWarnC: 80,
        gpuTempCriticalC: "hot",
        diskPct: 75,
        memoryWarnFreeGb: 6,
        memoryCriticalFreeGb: 1,
        linkMinGbps: 2.5,
        bogus: 1,
      })
    ).toEqual({
      gpuTempWarnC: 80,
      gpuTempCriticalC: null,
      diskPct: 75,
      memoryWarnFreeGb: 6,
      memoryCriticalFreeGb: 1,
      linkMinGbps: 2.5,
    });
  });

  it("returns null when nothing is set or values are out of range", () => {
    expect(sanitizeAlertThresholds(null)).toBeNull();
    expect(sanitizeAlertThresholds({})).toBeNull();
    expect(sanitizeAlertThresholds({ gpuTempWarnC: 500, diskPct: 10 })).toBeNull();
  });
});

describe("effectiveAlertThresholds", () => {
  it("inherits globals and defaults field by field", () => {
    const eff = effectiveAlertThresholds(null, { warnC: 82, criticalC: 95 });
    expect(eff).toEqual({ warnC: 82, criticalC: 95, diskPct: 90, memoryWarnMb: 3072, memoryCriticalMb: 1536, linkMinMbps: 1000 });
    expect(effectiveAlertThresholds(undefined).warnC).toBe(85);
  });

  it("per-unit overrides win, including single-sided temperature overrides", () => {
    const eff = effectiveAlertThresholds({ gpuTempWarnC: 70, diskPct: 80, linkMinGbps: 2.5 }, { warnC: 85, criticalC: 90 });
    expect(eff.warnC).toBe(70);
    expect(eff.criticalC).toBe(90);
    expect(eff.diskPct).toBe(80);
    expect(eff.linkMinMbps).toBe(2500);
  });

  it("falls back when the resolved pair is inconsistent", () => {
    // Override warn above the inherited critical: whole pair falls back to globals.
    const eff = effectiveAlertThresholds({ gpuTempWarnC: 95 }, { warnC: 85, criticalC: 90 });
    expect(eff.warnC).toBe(85);
    expect(eff.criticalC).toBe(90);
    // Memory warn must exceed critical.
    const mem = effectiveAlertThresholds({ memoryWarnFreeGb: 1, memoryCriticalFreeGb: 4 });
    expect(mem.memoryWarnMb).toBe(3072);
    expect(mem.memoryCriticalMb).toBe(1536);
    const memOk = effectiveAlertThresholds({ memoryWarnFreeGb: 8, memoryCriticalFreeGb: 2 });
    expect(memOk.memoryWarnMb).toBe(8192);
    expect(memOk.memoryCriticalMb).toBe(2048);
  });
});
