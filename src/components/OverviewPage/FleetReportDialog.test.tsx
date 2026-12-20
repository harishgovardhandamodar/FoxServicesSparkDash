import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupRenders, flush, render } from "../../testing/render";
import { makeSpark } from "../../testing/fixtures";
import { fetchEvents, fetchFleetEnergy } from "../../api/client";
import { fetchLlmTokenTotals } from "../../api/llmTokenClient";
import { fetchModelPrices } from "../../api/costClient";
import { FleetReportDialog } from "./FleetReportDialog";

vi.mock("../../api/client", () => ({ fetchFleetEnergy: vi.fn(), fetchEvents: vi.fn() }));
vi.mock("../../api/llmTokenClient", () => ({ fetchLlmTokenTotals: vi.fn() }));
vi.mock("../../api/costClient", () => ({ fetchModelPrices: vi.fn(), fetchModelPricesRefresh: vi.fn() }));

describe("FleetReportDialog", () => {
  beforeEach(() => {
    cleanupRenders();
    localStorage.clear();
    vi.mocked(fetchLlmTokenTotals).mockReset().mockResolvedValue({
      range: "7d",
      series: [
        {
          sparkId: "alpha",
          port: 8888,
          models: [{ modelId: "qwen3", promptTokens: 2_000_000, completionTokens: 500_000, cachedTokens: 250_000, cacheReported: true, unreportedPromptTokens: 0 }],
        },
      ],
    } as never);
    vi.mocked(fetchFleetEnergy).mockReset().mockResolvedValue({
      energy24hKwh: 24.5,
      energy31dKwh: 700,
      currentWatts30s: 842,
      whPerOutputToken24h: 0.002,
    } as never);
    vi.mocked(fetchEvents).mockReset().mockResolvedValue([
      { id: 3, ts: Date.now(), type: "bench.decode.finished", severity: "success", sparkId: "alpha", sparkName: "Spark alpha", message: "Decode bench finished on Spark alpha: 86 tok/s" },
      { id: 2, ts: Date.now(), type: "spark.online", severity: "info", sparkId: "alpha", sparkName: "Spark alpha", message: "Spark alpha came online" },
    ] as never);
    vi.mocked(fetchModelPrices).mockReset().mockResolvedValue({
      source: "fixture",
      models: [
        {
          id: "gpt-test",
          provider: "test",
          mode: "chat",
          inputCostPerToken: 1e-6,
          outputCostPerToken: 2e-6,
          cacheReadCostPerToken: 1e-7,
          cacheWriteCostPerToken: null,
          maxInputTokens: null,
          maxOutputTokens: null,
        },
      ],
    } as never);
    localStorage.setItem("foxdash.cost.model", "gpt-test");
  });

  it("builds the report from live fetches and copies it as Markdown", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.assign(navigator, { clipboard: { writeText } });
    const { container } = render(
      <FleetReportDialog
        open
        onClose={vi.fn()}
        sparks={[makeSpark("alpha"), { ...makeSpark("beta"), online: false }]}
        serverAlerts={[
          {
            key: "alpha:hot",
            ruleId: "hot",
            ruleName: "GPU hot",
            unitId: "alpha",
            unitName: "Spark alpha",
            severity: "critical",
            state: "firing",
            label: "GPU is running hot",
            summary: "92C",
            startsAt: Date.now(),
            firingAt: Date.now(),
          },
        ] as never}
      />
    );
    await flush();

    expect(container.textContent).toContain("# Fleet weekly report");
    expect(container.textContent).toContain("1 of 2 units online");
    expect(container.textContent).toContain("Spark alpha: GPU is running hot");
    expect(container.textContent).toContain("Priced as gpt-test:");
    expect(container.textContent).toContain("Decode bench finished on Spark alpha: 86 tok/s");

    const copy = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Copy Markdown")!;
    act(() => copy.click());
    await flush();
    expect(writeText).toHaveBeenCalledOnce();
    expect(String(writeText.mock.calls[0][0])).toContain("# Fleet weekly report");
  });

  it("still renders with unavailable sections when every fetch fails", async () => {
    vi.mocked(fetchLlmTokenTotals).mockRejectedValue(new Error("down"));
    vi.mocked(fetchFleetEnergy).mockRejectedValue(new Error("down"));
    vi.mocked(fetchEvents).mockRejectedValue(new Error("down"));
    vi.mocked(fetchModelPrices).mockRejectedValue(new Error("down"));
    const { container } = render(<FleetReportDialog open onClose={vi.fn()} sparks={[makeSpark("alpha")]} serverAlerts={null} />);
    await flush();
    expect(container.textContent).toContain("Token totals unavailable");
    expect(container.textContent).toContain("Energy unavailable");
    expect(container.textContent).toContain("All units online");
  });
});
