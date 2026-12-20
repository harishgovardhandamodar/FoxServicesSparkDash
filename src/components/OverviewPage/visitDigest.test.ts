import { afterEach, describe, expect, it } from "vitest";
import {
  VISIT_BASELINE_KEY,
  computeVisitDigest,
  digestHasChanges,
  readVisitBaseline,
  writeVisitBaseline,
  type VisitBaseline,
} from "./visitDigest";

const NOW = Date.now();

const baseline: VisitBaseline = {
  savedAt: NOW - 3_600_000,
  online: { a: "Spark a", gone: "Spark gone" },
  alerts: { old: "Spark a: GPU hot", keep: "Spark a: link slow" },
  tokensToday: 1000,
  energy24hKwh: 10,
};

const current = {
  online: { a: "Spark a", b: "Spark b" },
  alerts: { keep: "Spark a: link slow", fresh: "Spark b: disk full" },
  tokensToday: 1500,
  energy24hKwh: 12.5,
  now: NOW,
};

describe("computeVisitDigest", () => {
  it("reports new/resolved alerts and online/offline changes", () => {
    const d = computeVisitDigest(baseline, current);
    expect(d.newAlertLabels).toEqual(["Spark b: disk full"]);
    expect(d.resolvedAlertLabels).toEqual(["Spark a: GPU hot"]);
    expect(d.cameOnline).toEqual(["Spark b"]);
    expect(d.wentOffline).toEqual(["Spark gone"]);
    expect(digestHasChanges(d)).toBe(true);
  });

  it("deltas tokens only within the same local day, energy always", () => {
    const d = computeVisitDigest(baseline, current);
    expect(d.tokenDelta).toBe(500);
    expect(d.energyDeltaKwh).toBeCloseTo(2.5);

    const nextDay = computeVisitDigest(baseline, { ...current, now: NOW + 26 * 3_600_000 });
    expect(nextDay.tokenDelta).toBeNull();
    expect(nextDay.energyDeltaKwh).toBeCloseTo(2.5);
  });

  it("is empty when nothing changed", () => {
    const d = computeVisitDigest(baseline, { ...baseline, now: NOW });
    expect(digestHasChanges(d)).toBe(false);
    expect(d.tokenDelta).toBe(0);
  });

  it("treats missing measurements as unknown, not zero", () => {
    const d = computeVisitDigest(
      { ...baseline, tokensToday: null, energy24hKwh: null },
      { ...current, tokensToday: 5, energy24hKwh: 5 }
    );
    expect(d.tokenDelta).toBeNull();
    expect(d.energyDeltaKwh).toBeNull();
  });
});

describe("baseline storage", () => {
  afterEach(() => localStorage.removeItem(VISIT_BASELINE_KEY));

  it("round-trips and rejects corrupt entries", () => {
    writeVisitBaseline(baseline);
    expect(readVisitBaseline()).toEqual(baseline);

    localStorage.setItem(VISIT_BASELINE_KEY, "{nope");
    expect(readVisitBaseline()).toBeNull();
    localStorage.setItem(VISIT_BASELINE_KEY, JSON.stringify({ savedAt: "soon" }));
    expect(readVisitBaseline()).toBeNull();
  });
});
