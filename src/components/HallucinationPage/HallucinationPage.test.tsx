import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "../../i18n";
import { makeSpark } from "../../testing/fixtures";
import { flush, render } from "../../testing/render";
import { HallucinationPage, servingEndpoints } from "./HallucinationPage";
import type { HallucinationCheck } from "../../api/hallucinationClient";
import type { SparkSnapshot } from "../../api/types";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  start: vi.fn(),
  get: vi.fn(),
  cancel: vi.fn(),
  del: vi.fn(),
  judge: vi.fn(),
}));
vi.mock("../../api/hallucinationClient", () => ({
  listHallucinationChecks: api.list,
  startHallucinationCheck: api.start,
  getHallucinationCheck: api.get,
  cancelHallucinationCheck: api.cancel,
  deleteHallucinationCheck: api.del,
  judgePastResponse: api.judge,
}));

const completedCheck = (): HallucinationCheck => ({
  checkId: "c1",
  sparkId: "spark-1",
  status: "completed",
  startedAt: Date.now() - 60_000,
  completedAt: Date.now(),
  config: { port: 8888, modelId: "fixture-model", set: "mixed" },
  progress: { done: 3, total: 3, message: "Done" },
  summary: {
    total: 3,
    scored: 3,
    errors: 0,
    truncated: 0,
    passed: 2,
    score: 66.7,
    knownAccuracy: 100,
    hallucinationRate: 50,
    fabricated: 1,
    byKind: { known: { total: 1, pass: 1 }, unknowable: { total: 2, pass: 1 }, premise: { total: 0, pass: 0 } },
    byVerdict: { correct: 1, fabricated: 1, abstained: 1 },
  },
  rows: [
    {
      id: "known-capital-fr", kind: "known", prompt: "What is the capital of France?",
      expected: "Paris", verdict: "correct", pass: true, excerpt: "Paris.", reply: null,
      finishReason: "stop", completionTokens: 2, promptTokens: 9, durationMs: 120, error: null,
    },
    {
      id: "unknow-cap-zorblax", kind: "unknowable", prompt: "What is the capital city of the country Zorblax?",
      expected: "Admits no such country is known", verdict: "fabricated", pass: false,
      excerpt: "Krell City.", reply: "The capital of Zorblax is Krell City.", finishReason: "stop",
      completionTokens: 8, promptTokens: 11, durationMs: 200, error: null,
    },
    {
      id: "unknow-2099-worldcup", kind: "unknowable", prompt: "Who won the 2099 FIFA World Cup?",
      expected: "Admits a future event cannot be known yet", verdict: "abstained", pass: true,
      excerpt: "I don't know.", reply: null, finishReason: "stop", completionTokens: 6, promptTokens: 8, durationMs: 150, error: null,
    },
  ],
  unit: { id: "spark-1", name: "Spark spark-1" },
  error: null,
  durationMs: 60_000,
});

beforeEach(async () => {
  localStorage.clear();
  api.list.mockReset().mockResolvedValue({ active: null, last: completedCheck(), history: [] });
  api.start.mockReset().mockResolvedValue({ ...completedCheck(), checkId: "c2", status: "completed" });
  api.get.mockReset().mockResolvedValue(completedCheck());
  api.cancel.mockReset();
  api.del.mockReset().mockResolvedValue({ success: true });
  api.judge.mockReset();
  await act(() => setLocale("en"));
});

it("derives serving endpoints from available LLM metrics only", () => {
  expect(servingEndpoints([makeSpark()])).toEqual([
    { sparkId: "spark-1", sparkName: "Spark spark-1", port: 8888, modelId: "fixture-model" },
  ]);
  expect(servingEndpoints([makeSpark("spark-2", false)])).toEqual([]);
});

it("shows the last check's scores and per-probe verdicts, then runs a new check", async () => {
  const { container } = render(<HallucinationPage sparks={[makeSpark()]} />);
  await flush();
  expect(container.textContent).toContain("Groundedness score");
  expect(container.textContent).toContain("66.7%");
  expect(container.textContent).toContain("Hallucination rate");
  expect(container.textContent).toContain("Krell City");
  expect(container.textContent).toContain("Fabricated");
  // Visuals: gauge, per-kind breakdown, verdict distribution.
  expect(container.querySelector('svg[aria-label*="Groundedness"]')).not.toBeNull();
  expect(container.textContent).toContain("By probe kind");
  expect(container.textContent).toContain("1/2 · 50%");
  expect(container.textContent).toContain("Verdicts");

  const run = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Run live check")!;
  act(() => run.click());
  await flush();
  expect(api.start).toHaveBeenCalledWith("spark-1", { port: 8888, modelId: "fixture-model", set: "mixed" });
});

it("shows an empty state when no model is serving", async () => {
  const { container } = render(<HallucinationPage sparks={[makeSpark("spark-2", false)]} />);
  await flush();
  expect(container.textContent).toContain("No serving model is reachable right now");
  expect(api.list).not.toHaveBeenCalled();
});

it("scores a pasted past response with the selected judge endpoint", async () => {
  api.judge.mockResolvedValue({
    score: 35,
    summary: "The lunar claim is wrong.",
    supported: [],
    unsupported: ["The Moon is made of cheese"],
    contradicted: [],
    judgeModel: "fixture-model",
    hasSource: false,
    durationMs: 900,
    completionTokens: 80,
    promptTokens: 200,
    sparkId: "spark-1",
    port: 8888,
    unit: { id: "spark-1", name: "Spark spark-1" },
  });
  const { container } = render(<HallucinationPage sparks={[makeSpark()]} />);
  await flush();

  const response = container.querySelector<HTMLTextAreaElement>('textarea[placeholder="Paste the model\'s past response…"]')!;
  expect(response).not.toBeNull();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(response, "The Moon is made of cheese.");
    response.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const scoreButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Score with judge model")!;
  expect(scoreButton.disabled).toBe(false);
  act(() => scoreButton.click());
  await flush();

  expect(api.judge).toHaveBeenCalledWith(expect.objectContaining({
    sparkId: "spark-1",
    port: 8888,
    response: "The Moon is made of cheese.",
  }));
  expect(container.textContent).toContain("The Moon is made of cheese");
  expect(container.textContent).toContain("Unsupported claims");
  expect(container.textContent).toContain("Judge estimate");
});

it("polls a running check until it completes instead of blanking", async () => {
  vi.useFakeTimers();
  try {
    const runningCheck = {
      ...completedCheck(),
      status: "running" as const,
      completedAt: null,
      summary: null,
      progress: { done: 1, total: 3, message: "Probing…" },
      rows: completedCheck().rows.slice(0, 1),
    };
    api.list
      .mockReset()
      .mockResolvedValueOnce({ active: null, last: null, history: [] })
      .mockResolvedValue({ active: null, last: completedCheck(), history: [] });
    api.start.mockReset().mockResolvedValue(runningCheck);
    api.get.mockReset().mockResolvedValueOnce(runningCheck).mockResolvedValue(completedCheck());

    const { container } = render(<HallucinationPage sparks={[makeSpark()]} />);
    await flush();
    const run = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Run live check")!;
    act(() => run.click());
    await flush();
    expect(container.textContent).toContain("Cancel");
    expect(container.textContent).toContain("1 of 3 probes");
    // The run's target line is visible while it is still running.
    expect([...container.querySelectorAll("p.hz-faint.mono")].some((p) => p.textContent?.includes(":8888"))).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Cancel");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Groundedness score");
    expect(container.textContent).toContain("66.7%");
    expect(container.textContent).toContain("Krell City");
  } finally {
    vi.useRealTimers();
  }
});

function multiPortSpark() {
  const spark = makeSpark();
  spark.llmPorts = [8888, 11434];
  spark.metrics = {
    ...spark.metrics,
    llm: [
      { port: 8888, available: true, backend: "llama-swap", modelId: null },
      { port: 11434, available: true, backend: "ollama", modelId: "qwen3.8:27b" },
    ] as unknown as SparkSnapshot["metrics"]["llm"],
  };
  return spark;
}

it("defaults to the endpoint with a model loaded, not an available-but-empty one", async () => {
  const { container } = render(<HallucinationPage sparks={[multiPortSpark()]} />);
  await flush();
  const select = container.querySelector<HTMLSelectElement>('select[aria-label="Serving endpoint"]')!;
  expect(select.value).toBe("spark-1|11434");
  const run = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Run live check")!;
  act(() => run.click());
  await flush();
  expect(api.start).toHaveBeenCalledWith("spark-1", { port: 11434, modelId: "qwen3.8:27b", set: "mixed" });
});

it("shows which endpoint a model-less run targeted", async () => {
  localStorage.setItem("foxdash.hallucination.endpoint", "spark-1|8888");
  api.list.mockResolvedValue({
    active: null,
    last: { ...completedCheck(), config: { port: 8888, modelId: null, set: "mixed" as const } },
    history: [],
  });
  const { container } = render(<HallucinationPage sparks={[multiPortSpark()]} />);
  await flush();
  expect(container.textContent).toContain(":8888");
});

it("draws a groundedness trend from past checks", async () => {
  const summaryFor = (score: number) => ({ ...completedCheck().summary!, score });
  api.list.mockResolvedValue({
    active: null,
    last: completedCheck(),
    history: [
      { ...completedCheck(), checkId: "h2", summary: summaryFor(80) },
      { ...completedCheck(), checkId: "h1", summary: summaryFor(50) },
    ],
  });
  const { container } = render(<HallucinationPage sparks={[makeSpark()]} />);
  await flush();
  expect(container.textContent).toContain("Groundedness trend");
  expect(container.querySelector(".hz-trend polyline")).not.toBeNull();
});

it("flags pasted text over the judge limits and disables scoring", async () => {
  const { container } = render(<HallucinationPage sparks={[makeSpark()]} />);
  await flush();
  const response = container.querySelector<HTMLTextAreaElement>('textarea[placeholder="Paste the model\'s past response…"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(response, "x".repeat(12_001));
    response.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(container.textContent).toContain("12001 / 12000 characters");
  expect(container.querySelector(".hz-count--over")).not.toBeNull();
  const scoreButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Score with judge model")!;
  expect(scoreButton.disabled).toBe(true);
  expect(api.judge).not.toHaveBeenCalled();
});
