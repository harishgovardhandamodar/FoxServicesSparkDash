import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupRenders, flush, render } from "../../testing/render";
import { makeSpark } from "../../testing/fixtures";
import { fetchLlmTokenTotals } from "../../api/llmTokenClient";
import { fetchEnergyHistory, fetchFleetEnergy, fetchTokenHistory } from "../../api/client";
import { useVisitDigest, VISIT_BASELINE_KEY, readVisitBaseline } from "./visitDigest";
import { VisitDigestBanner } from "./VisitDigestBanner";

vi.mock("../../api/llmTokenClient", () => ({ fetchLlmTokenTotals: vi.fn() }));
vi.mock("../../api/client", () => ({ fetchFleetEnergy: vi.fn(), fetchTokenHistory: vi.fn(), fetchEnergyHistory: vi.fn() }));

function Probe() {
  const { digest, dismiss } = useVisitDigest(
    [makeSpark("a"), makeSpark("b")],
    [
      {
        key: "b:disk",
        ruleId: "disk",
        ruleName: "Disk full",
        unitId: "b",
        unitName: "Spark b",
        severity: "critical",
        state: "firing",
        label: "Disk is full",
        summary: "98% used",
        startsAt: Date.now(),
        firingAt: Date.now(),
      },
    ] as never
  );
  return digest ? <VisitDigestBanner digest={digest} onDismiss={dismiss} /> : <p>no digest</p>;
}

describe("visit digest banner", () => {
  beforeEach(() => {
    cleanupRenders();
    localStorage.removeItem(VISIT_BASELINE_KEY);
    vi.mocked(fetchLlmTokenTotals).mockReset().mockResolvedValue({
      range: "today",
      series: [{ sparkId: "a", port: 8888, models: [{ modelId: "m", promptTokens: 1400, completionTokens: 100, cachedTokens: 0, cacheReported: false, unreportedPromptTokens: 1400 }] }],
    } as never);
    vi.mocked(fetchFleetEnergy).mockReset().mockResolvedValue({ energy24hKwh: 12.5 } as never);
    // Previous-window histories: 24h of token hours (1000 tok/h) and energy
    // hours (250 Wh each = 6 kWh) ending 24h ago → trends 1500−24000 = −22.5k
    // tokens and 12.5−6 = +6.50 kWh vs the previous window.
    const H = 3_600_000;
    const anchor = Math.floor(Date.now() / H) * H;
    const key = (ms: number) => new Date(ms).toISOString().slice(0, 13);
    const tokenRows = Array.from({ length: 24 }, (_, i) => ({
      t: key(anchor - (48 - i) * H), sparkId: "a", port: 8888, modelId: "m",
      promptTokens: 900, completionTokens: 100, cachedTokens: 0, cacheReported: true, unreportedPromptTokens: 0,
    }));
    vi.mocked(fetchTokenHistory).mockReset().mockResolvedValue({
      generatedAt: Date.now(), retention: { days: 35, hours: 72 }, firstDay: null,
      firstHour: key(anchor - 48 * H), day: [], hour: tokenRows,
    } as never);
    const energyRows = Array.from({ length: 24 }, (_, i) => ({
      t: anchor - (48 - i) * H, nodeWh: { a: 250 }, nodeCoverageMs: { a: H }, avgWatts: null,
      fleetEnergyWh: 0, fleetCoverageMs: 0, outputTokens: 0, coveredOutputTokens: 0,
    }));
    vi.mocked(fetchEnergyHistory).mockReset().mockResolvedValue({ hourly: energyRows } as never);
  });

  it("shows what changed since the stored baseline and re-baselines on dismiss", async () => {
    localStorage.setItem(
      VISIT_BASELINE_KEY,
      JSON.stringify({
        savedAt: Date.now() - 3_600_000,
        online: { a: "Spark a", gone: "Spark gone" },
        alerts: { old: "Spark a: GPU hot" },
        tokensToday: 1000,
        energy24hKwh: 10,
      })
    );
    const { container } = render(<Probe />);
    await flush();

    expect(container.textContent).toContain("Since your last visit");
    expect(container.textContent).toContain("Spark b: Disk is full");
    expect(container.textContent).toContain("Spark a: GPU hot");
    expect(container.textContent).toContain("Now online: Spark b");
    expect(container.textContent).toContain("Now offline: Spark gone");
    expect(container.textContent).toContain("+500");
    expect(container.textContent).toContain("+2.50 kWh");
    // Previous-window trends ride along on the same lines.
    expect(container.textContent).toContain("vs previous 24 h");
    expect(container.textContent).toContain("-22.5k");
    expect(container.textContent).toContain("+6.50 kWh vs previous 24 h");

    const dismiss = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Dismiss")!;
    act(() => dismiss.click());
    await flush();
    expect(container.textContent).toContain("no digest");
    expect(readVisitBaseline()?.tokensToday).toBe(1500);
    expect(readVisitBaseline()?.online).toEqual({ a: "Spark a", b: "Spark b" });
  });

  it("stays quiet on a first visit and just captures the baseline", async () => {
    const { container } = render(<Probe />);
    await flush();
    expect(container.textContent).toContain("no digest");
    expect(readVisitBaseline()?.online).toEqual({ a: "Spark a", b: "Spark b" });
  });
});
