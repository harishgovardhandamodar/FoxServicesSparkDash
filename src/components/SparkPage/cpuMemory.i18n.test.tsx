import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "../../i18n";
import { makeSpark } from "../../testing/fixtures";
import { render } from "../../testing/render";
import type { UnifiedMemoryMetrics } from "../../api/types";
import { UnifiedMemoryPanel } from "./UnifiedMemoryPanel";

vi.mock("../../hooks/metricsStore", () => ({
  useMetricsHistoryTail: (_id: string, key: string) => key === "cpu.temp" ? [40, 45] : [20, 25],
}));

beforeEach(async () => {
  await act(() => setLocale("en"));
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(async () => {
  expect(fetch).not.toHaveBeenCalled();
  await act(() => setLocale("en"));
  vi.unstubAllGlobals();
});

const memory: UnifiedMemoryMetrics = {
  total: 8192, gpuUsed: 4096, cpuUsed: 1024, used: 5120, available: 3072,
  percentage: 62.5, oomRisk: "high", bandwidth: { current: 12.5, peak: 100 },
};

it("names the loaded models filling the weights slice, deduped with resident discoveries", () => {
  const llm = [{
    ...makeSpark("memory").metrics.llm![0],
    available: true, backend: "ollama" as const, port: 11434,
    modelId: "m-loaded-a", models: ["m-loaded-a", "m-loaded-b", "m-downloaded-only"],
    loadedModels: ["m-loaded-a", "m-loaded-b"],
  }];
  const { container } = render(
    <UnifiedMemoryPanel um={memory} gpu={null} llm={llm} residentModels={[
      { modelId: "m-loaded-b", container: "ollama" },
      { modelId: "cont-model", container: "my-vllm" },
    ]} />,
  );
  expect(container.textContent).toContain("Loaded models");
  expect(container.textContent).toContain("m-loaded-a");
  expect(container.textContent).toContain("m-loaded-b");
  expect(container.textContent).toContain("cont-model");
  expect(container.textContent).toContain("my-vllm");
  expect(container.textContent).not.toContain("m-downloaded-only");
});

it("shows no bandwidth tag when bandwidth was not measured", () => {
  const { container } = render(<UnifiedMemoryPanel um={{ ...memory, bandwidth: { current: null, peak: 400 } }} gpu={null} llm={[]} />);
  expect(container.textContent).not.toContain("GB/s");
});
