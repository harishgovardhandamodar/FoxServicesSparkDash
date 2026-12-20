import { describe, expect, it } from "vitest";
import { budgetAlertLevel, budgetFraction, projectMonthEndKwh } from "./energyBudget";

const START = Date.UTC(2026, 11, 1);
const END = Date.UTC(2027, 0, 1);

describe("energy budget math", () => {
  it("computes the used fraction and rejects unset budgets", () => {
    expect(budgetFraction(250, 1000)).toBeCloseTo(0.25);
    expect(budgetFraction(100, null)).toBeNull();
    expect(budgetFraction(100, 0)).toBeNull();
    expect(budgetFraction(null, 100)).toBeNull();
  });

  it("projects month-end from the current pace", () => {
    // Half-way through a 31-day month at 310 kWh → 620 projected.
    const halfway = START + (END - START) / 2;
    expect(projectMonthEndKwh({ monthKwh: 310, monthStartMs: START, monthEndMs: END, nowMs: halfway })).toBeCloseTo(620);
    // Before the month starts there is no pace yet.
    expect(projectMonthEndKwh({ monthKwh: 0, monthStartMs: START, monthEndMs: END, nowMs: START - 1 })).toBeNull();
    // A closed month projects to its actual total.
    expect(projectMonthEndKwh({ monthKwh: 500, monthStartMs: START, monthEndMs: END, nowMs: END + 1000 })).toBe(500);
  });

  it("alerts at 80% warning and 100% critical", () => {
    expect(budgetAlertLevel(79, 100)).toBeNull();
    expect(budgetAlertLevel(80, 100)).toBe("warning");
    expect(budgetAlertLevel(99, 100)).toBe("warning");
    expect(budgetAlertLevel(100, 100)).toBe("critical");
    expect(budgetAlertLevel(500, null)).toBeNull();
  });
});
