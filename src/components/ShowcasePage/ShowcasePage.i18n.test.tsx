import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { fetchSparkMetrics, fetchSparks, getShowcase, listShowcase, startShowcase } from "../../api/client";
import type { SparkConfig, SparkSnapshot } from "../../api/types";
import { setLocale } from "../../i18n";
import { makeSpark } from "../../testing/fixtures";
import { flush, render } from "../../testing/render";
import { ShowcasePage } from "./ShowcasePage";

vi.mock("../../api/client", () => ({
  cancelShowcase: vi.fn(),
  cancelShowcaseBeacon: vi.fn(),
  clearShowcaseHistory: vi.fn(),
  fetchSparkMetrics: vi.fn(),
  fetchSparks: vi.fn(),
  getShowcase: vi.fn(),
  listShowcase: vi.fn(),
  startShowcase: vi.fn(),
}));

afterEach(async () => {
  vi.restoreAllMocks();
  await act(() => setLocale("en"));
});

it("localizes the clear-history confirmation after a locale switch", async () => {
  vi.mocked(fetchSparks).mockResolvedValue({
    sparks: [makeSpark() as unknown as SparkConfig],
  });
  vi.mocked(fetchSparkMetrics).mockResolvedValue({ metrics: { llm: [] } } as never);
  vi.mocked(listShowcase).mockResolvedValue({
    active: null,
    history: [{
      sessionId: "session-1", sparkId: "spark-1", status: "completed", port: 8000,
      streamCount: 1, totalTokens: 0, meanDecodeTps: 0, peakStreamTps: 0,
    }],
  });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { container } = render(<ShowcasePage sparkId="spark-1" embedded />);
  await flush();
  await flush();
  await act(() => setLocale("zh-CN"));
  await flush();

  expect(container.textContent).toContain("历史");
  const historyButton = [...container.querySelectorAll("button")]
    .find((button) => button.textContent?.startsWith("历史"))!;
  act(() => historyButton.click());
  await flush();
  const clearButton = [...container.querySelectorAll("button")]
    .find((button) => button.textContent === "清空")!;
  act(() => clearButton.click());

  expect(confirm).toHaveBeenCalledWith("清空此 Spark 的全部已保存演示历史？");
});

it("auto-corrects the default port to an available endpoint with a model", async () => {
  const spark = makeSpark();
  spark.llmPorts = [8888, 11434];
  spark.metrics = {
    ...spark.metrics,
    llm: [
      { port: 8888, available: false, backend: null, modelId: null },
      { port: 11434, available: true, backend: "ollama", modelId: "qwen3.8:27b" },
    ] as unknown as SparkSnapshot["metrics"]["llm"],
  };
  vi.mocked(fetchSparks).mockResolvedValue({ sparks: [spark as unknown as SparkConfig] });
  vi.mocked(fetchSparkMetrics).mockResolvedValue({ metrics: { llm: spark.metrics.llm } } as never);
  vi.mocked(listShowcase).mockResolvedValue({ active: null, history: [] });
  const { container } = render(<ShowcasePage sparkId="spark-1" embedded />);
  await flush();
  await flush();
  const portSelect = container.querySelector<HTMLSelectElement>("select")!;
  expect(portSelect.value).toBe("11434");
  expect(container.textContent).toContain("qwen3.8:27b");
});

it("offers the selected endpoint's models and sends the chosen one on Run", async () => {
  const spark = makeSpark();
  spark.llmPorts = [8888, 11434];
  spark.metrics = {
    ...spark.metrics,
    llm: [
      { port: 8888, available: false, backend: null, modelId: null, models: [], loadedModels: [] },
      {
        port: 11434, available: true, backend: "ollama", modelId: "qwen3.8:27b",
        models: ["qwen3.8:27b", "llama3.2:3b", "gemma4:31b"], loadedModels: ["qwen3.8:27b"],
      },
    ] as unknown as SparkSnapshot["metrics"]["llm"],
  };
  vi.mocked(fetchSparks).mockResolvedValue({ sparks: [spark as unknown as SparkConfig] });
  vi.mocked(fetchSparkMetrics).mockResolvedValue({ metrics: { llm: spark.metrics.llm } } as never);
  vi.mocked(listShowcase).mockResolvedValue({ active: null, history: [] });
  vi.mocked(startShowcase).mockResolvedValue({ sessionId: "s1", status: "running" });
  vi.mocked(getShowcase).mockResolvedValue({
    sessionId: "s1", sparkId: "spark-1", status: "completed", rev: 1, port: 11434,
    modelId: "llama3.2:3b", streams: [],
  } as never);
  const { container } = render(<ShowcasePage sparkId="spark-1" embedded />);
  await flush();
  await flush();

  const modelSelect = [...container.querySelectorAll<HTMLSelectElement>("select")].find((s) =>
    [...s.options].some((o) => o.textContent === "llama3.2:3b")
  )!;
  expect(modelSelect).toBeTruthy();
  expect(modelSelect.value).toBe("qwen3.8:27b");

  act(() => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(modelSelect, "llama3.2:3b");
    modelSelect.dispatchEvent(new Event("input", { bubbles: true }));
    modelSelect.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
  expect(modelSelect.value).toBe("llama3.2:3b");

  const run = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Run")!;
  act(() => run.click());
  await flush();
  expect(vi.mocked(startShowcase)).toHaveBeenCalledWith(
    "spark-1",
    expect.objectContaining({ port: 11434, modelId: "llama3.2:3b" })
  );
});
