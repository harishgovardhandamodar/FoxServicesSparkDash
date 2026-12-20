import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupRenders, flush, render } from "../../testing/render";
import { makeSpark } from "../../testing/fixtures";
import { fetchLlmTokenTotals } from "../../api/llmTokenClient";
import { fetchFleetEnergy } from "../../api/client";
import { useVisitDigest, VISIT_BASELINE_KEY, readVisitBaseline } from "./visitDigest";
import { VisitDigestBanner } from "./VisitDigestBanner";

vi.mock("../../api/llmTokenClient", () => ({ fetchLlmTokenTotals: vi.fn() }));
vi.mock("../../api/client", () => ({ fetchFleetEnergy: vi.fn() }));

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
