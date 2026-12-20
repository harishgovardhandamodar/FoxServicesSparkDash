import { afterEach, describe, expect, it } from "vitest";
import {
  VISIT_BASELINE_KEY,
  computeVisitDigest,
  digestHasChanges,
  energyPrevious24hKwh,
  readVisitBaseline,
  tokensPrevious24h,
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

  it("derives previous-window trends from the capture-time previous windows", () => {
    const d = computeVisitDigest(baseline, { ...current, tokensPrev24h: 2000, energyPrev24hKwh: 10 });
    expect(d.tokenTrendDelta).toBe(-500);
    expect(d.energyTrendDeltaKwh).toBeCloseTo(2.5);
    // Trends alone do not raise the banner — they only annotate a change.
    const quiet = computeVisitDigest(baseline, { ...baseline, now: NOW, tokensPrev24h: 400, energyPrev24hKwh: 6 });
    expect(quiet.tokenTrendDelta).toBe(600);
    expect(digestHasChanges(quiet)).toBe(false);
  });

  it("leaves trends unknown when a previous window is missing", () => {
    const d = computeVisitDigest(baseline, { ...current, tokensPrev24h: null, energyPrev24hKwh: null });
    expect(d.tokenTrendDelta).toBeNull();
    expect(d.energyTrendDeltaKwh).toBeNull();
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

describe("previous-window helpers", () => {
  const H = 3_600_000;
  const key = (ms: number) => new Date(ms).toISOString().slice(0, 13);
  const row = (ms: number, promptTokens: number, completionTokens: number) =>
    ({ t: key(ms), sparkId: "a", port: 8888, modelId: "m", promptTokens, completionTokens, cachedTokens: 0, cacheReported: true, unreportedPromptTokens: 0 }) as never;

  it("sums the 24h window before the rolling window and requires coverage", () => {
    const now = Date.UTC(2026, 11, 20, 12, 30);
    const hourStart = (hAgo: number) => Math.floor(now / H) * H - hAgo * H;
    const hours = [hourStart(47), hourStart(30), hourStart(25), hourStart(24), hourStart(2)].map((ms, i) => row(ms, 100 * (i + 1), 10));
    const history = { firstHour: key(hourStart(47)), retention: { days: 35, hours: 72 }, generatedAt: now, firstDay: null, day: [], hour: hours } as unknown as Parameters<typeof tokensPrevious24h>[0];
    // In-window (bucket-aligned): -47h (110), -30h (210), -25h (310) → 630. The
    // -24h bucket opens the current rolling window and stays out.
    expect(tokensPrevious24h(history, now)).toBe(630);
    // History starting inside the previous window cannot prove the trend.
    const short = { ...history, firstHour: key(hourStart(30)) };
    expect(tokensPrevious24h(short, now)).toBeNull();
  });

  it("sums wall energy over the previous window and requires 75% coverage", () => {
    const now = Date.UTC(2026, 11, 20, 12, 30);
    const start = Math.floor(now / H) * H;
    const hourly = Array.from({ length: 24 }, (_, i) => ({
      t: start - (48 - i) * H,
      nodeWh: {},
      nodeCoverageMs: H,
      avgWatts: null,
      fleetEnergyWh: 400,
      fleetCoverageMs: H,
      fleetWallWh: 500,
      outputTokens: 0,
      coveredOutputTokens: 0,
    })) as never[];
    const history = { hourly } as unknown as Parameters<typeof energyPrevious24hKwh>[0];
    expect(energyPrevious24hKwh(history, now)).toBeCloseTo(12); // 24 × 500Wh (wall preferred)
    const sparse = { hourly: hourly.slice(0, 6) } as unknown as Parameters<typeof energyPrevious24hKwh>[0];
    expect(energyPrevious24hKwh(sparse, now)).toBeNull();
  });
});
