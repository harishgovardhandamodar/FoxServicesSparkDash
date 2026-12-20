import { describe, expect, it } from "vitest";
import { fleetExceptions, isInMaintenance, maintenanceUntilOf } from "./fleetExceptions";

const offlineSpark = { id: "s1", name: "Spark 1", online: false, metrics: {} } as never;

describe("maintenance windows", () => {
  it("suppresses exceptions while active and resumes after expiry", () => {
    expect(fleetExceptions(offlineSpark).map((e) => e.id)).toEqual(["offline"]);

    const held = { ...(offlineSpark as object), maintenanceUntil: Date.now() + 3_600_000 } as never;
    expect(isInMaintenance(held)).toBe(true);
    expect(maintenanceUntilOf(held)).toBeGreaterThan(Date.now());
    expect(fleetExceptions(held)).toEqual([]);

    const expired = { ...(offlineSpark as object), maintenanceUntil: Date.now() - 1000 } as never;
    expect(isInMaintenance(expired)).toBe(false);
    expect(fleetExceptions(expired).map((e) => e.id)).toEqual(["offline"]);
  });

  it("treats missing or invalid windows as not in maintenance", () => {
    expect(maintenanceUntilOf({} as never)).toBeNull();
    expect(maintenanceUntilOf({ maintenanceUntil: "soon" } as never)).toBeNull();
    expect(isInMaintenance({} as never)).toBe(false);
  });
});

describe("per-unit disk threshold", () => {
  it("uses the unit override instead of the 90% default", () => {
    const spark = {
      id: "s1",
      name: "Spark 1",
      online: true,
      llmMonitoring: false,
      metrics: { storage: [{ percentage: 85 }] },
      alertThresholds: { diskPct: 80 },
    } as never;
    expect(fleetExceptions(spark).map((e) => e.id)).toEqual(["disk"]);
    expect(fleetExceptions(spark)[0].label).toContain("80%");

    const plain = { ...(spark as unknown as Record<string, unknown>), alertThresholds: null } as never;
    expect(fleetExceptions(plain)).toEqual([]);
  });
});
