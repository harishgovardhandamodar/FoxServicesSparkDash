import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { makeSpark } from "../../testing/fixtures";
import { flush, render } from "../../testing/render";
import { ClusterPage } from "./ClusterPage";
import type { ClusterBenchJob } from "../../api/clusterClient";

vi.mock("../../api/clusterClient", () => ({
  startClusterBench: vi.fn(),
  getActiveClusterBench: vi.fn(),
  getClusterBench: vi.fn(),
  listClusterBenchHistory: vi.fn(),
  cancelClusterBench: vi.fn(),
  clearClusterBenchHistory: vi.fn(),
  listClusterRecipes: vi.fn(),
  getClusterRecipe: vi.fn(),
  getClusterScenarios: vi.fn(),
  deployClusterRecipe: vi.fn(),
  getHfToken: vi.fn(),
  setHfToken: vi.fn(),
  clearHfToken: vi.fn(),
}));
vi.mock("../../api/client", () => ({
  startShowcase: vi.fn(),
  getShowcase: vi.fn(),
  cancelShowcase: vi.fn(),
  cancelShowcaseBeacon: vi.fn(),
  listPodmanVllm: vi.fn(),
}));

import {
  deployClusterRecipe,
  getActiveClusterBench,
  getClusterBench,
  getClusterRecipe,
  getClusterScenarios,
  getHfToken,
  listClusterBenchHistory,
  listClusterRecipes,
  setHfToken,
  startClusterBench,
} from "../../api/clusterClient";
import { listPodmanVllm } from "../../api/client";

const mockedListPodman = vi.mocked(listPodmanVllm);

const mockedStart = vi.mocked(startClusterBench);
const mockedActive = vi.mocked(getActiveClusterBench);
const mockedGet = vi.mocked(getClusterBench);
const mockedList = vi.mocked(listClusterBenchHistory);
const mockedListRecipes = vi.mocked(listClusterRecipes);
const mockedGetScenarios = vi.mocked(getClusterScenarios);
const mockedGetRecipe = vi.mocked(getClusterRecipe);
const mockedDeploy = vi.mocked(deployClusterRecipe);
const mockedGetHf = vi.mocked(getHfToken);
const mockedSetHf = vi.mocked(setHfToken);

function completedJob(): ClusterBenchJob {
  return {
    benchId: "run-1",
    status: "completed",
    sparkId: "spark-a",
    createdAt: 1700000000000,
    startedAt: 1700000000000,
    finishedAt: 1700000060000,
    config: {
      nodeIds: ["spark-a", "spark-b"],
      endpointSparkId: "spark-a",
      port: 8000,
      modelId: "deepseek-v4-flash",
      promptTokens: 16384,
      maxTokens: 400,
      concurrencies: [1, 2],
      temperature: 0.7,
      fabric: true,
      fabricBytes: 536870912,
    },
    progress: { phase: "done", message: "Completed", elapsedMs: 60000, currentConcurrency: null, live: null },
    results: {
      endpointSparkId: "spark-a",
      endpointName: "Spark spark-a",
      nodeIds: ["spark-a", "spark-b"],
      modelId: "deepseek-v4-flash",
      port: 8000,
      durationMs: 60000,
      prefill: { promptTokens: 16000, prefillTps: 800, ttftMs: 20000, totalMs: 20100, completionTokens: 100, error: null },
      waves: [
        { concurrency: 1, streamsOk: 1, streamsFailed: 0, meanDecodeTps: 40, medianDecodeTps: 40, meanTtftMs: 300, aggregateDecodeTps: 40, totalCompletionTokens: 400, durationMs: 10000, error: null },
        { concurrency: 2, streamsOk: 2, streamsFailed: 0, meanDecodeTps: 38, medianDecodeTps: 38, meanTtftMs: 320, aggregateDecodeTps: 76, totalCompletionTokens: 800, durationMs: 10500, error: null },
      ],
      peakDecodeTps: 76,
      totalCompletionTokens: 1300,
      energy: {
        totalWh: 2.5,
        byNode: {
          "spark-a": { wh: 1.5, coveredMs: 60000, peakMemBytes: 40e9, memTotalBytes: 128e9 },
          "spark-b": { wh: 1.0, coveredMs: 60000, peakMemBytes: 30e9, memTotalBytes: 128e9 },
        },
        whPer1kTokens: 1.9,
      },
      fabric: [
        { from: "spark-a", to: "spark-b", fromIp: "10.100.48.2", toIp: "10.100.48.3", netdev: "enp1s0f1np1", linkRateGbps: 200, bytes: 536870912, seconds: 2.5, gbps: 171.8, method: "python3 socket bulk transfer" },
      ],
      scenarios: [
        { id: "coding-gen", kind: "coding", contextTokens: 120, promptTokens: 120, completionTokens: 400, cachedTokens: 0, ttftMs: 300, prefillTps: 900, decodeTps: 40, totalMs: 10300, energyWh: 0.42, costEur: 0.0001, error: null },
      ],
      costs: { currency: "€", totalEur: 0.0011 },
      samples: [
        { kind: "decode x1", prompt: "Say the word ok", output: "cluster answer", promptTokens: 120, completionTokens: 400, ttftMs: 300, decodeTps: 40, error: null },
      ],
      series: [
        { t: 1700000000000, watts: 150, fabricBps: 1e9, memUsed: 70e9, nodes: { "spark-a": { watts: 100, memUsed: 40e9, memTotal: 128e9, roceBps: 1e9 }, "spark-b": { watts: 50, memUsed: 30e9, memTotal: 128e9, roceBps: 0 } } },
        { t: 1700000030000, watts: 160, fabricBps: 2e9, memUsed: 72e9, nodes: { "spark-a": { watts: 110, memUsed: 41e9, memTotal: 128e9, roceBps: 2e9 }, "spark-b": { watts: 50, memUsed: 31e9, memTotal: 128e9, roceBps: 0 } } },
        { t: 1700000060000, watts: 155, fabricBps: 1.5e9, memUsed: 71e9, nodes: { "spark-a": { watts: 105, memUsed: 40e9, memTotal: 128e9, roceBps: 1.5e9 }, "spark-b": { watts: 50, memUsed: 30e9, memTotal: 128e9, roceBps: 0 } } },
      ],
    },
    error: null,
  };
}

const DEEPSEEK_CONTAINER = {
  id: "abc12300000000000000000000000000000000000000000000000000000000000001",
  runtime: "docker",
  kind: "vllm",
  shortId: "abc123",
  name: "deepseek-v4-flash",
  image: "vllm/vllm-openai:deepseek-v4-flash",
  command: "vllm serve deepseek-ai/DeepSeek-V4-Flash --max-model-len 131072 --tensor-parallel-size 2",
  state: "running",
  running: true,
  status: "Up 2 hours",
  createdAt: "",
  networkMode: null,
  labels: {},
  model: "deepseek-ai/DeepSeek-V4-Flash",
  servedModelName: "DeepSeek-V4-Flash",
  servedModel: "DeepSeek-V4-Flash",
  contextLength: 131072,
  containerPort: 8000,
  hostPort: 18000,
  hostIp: null,
  models: [{ id: "DeepSeek-V4-Flash", maxModelLen: 131072 }],
  modelIds: ["DeepSeek-V4-Flash"],
  endpointAvailable: true,
  endpointError: null,
};

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  mockedListPodman.mockResolvedValue({
    available: true,
    containers: [DEEPSEEK_CONTAINER],
    error: null,
    unit: { id: "spark-a", name: "Spark spark-a", host: "127.0.0.1", isLocal: true },
  });
  mockedActive.mockResolvedValue({ job: null });
  mockedList.mockResolvedValue({ runs: [] });
  mockedListRecipes.mockResolvedValue({
    owner: "MiaAI-Lab",
    fetchedAt: "2026-12-21T00:00:00.000Z",
    cached: false,
    recipes: [
      {
        name: "DeepSeekV4-Flash-2x-DGX-Sparks",
        description: "DeepSeek V4 Flash on 2x DGX Sparks",
        htmlUrl: "https://github.com/MiaAI-Lab/DeepSeekV4-Flash-2x-DGX-Sparks",
        stars: 1529,
        pushedAt: "2026-10-04T00:00:00Z",
        language: "Python",
        topics: [],
        defaultBranch: "main",
        archived: false,
        isRecipe: true,
        isDeepSeek: true,
        source: "local",
      },
    ],
  });
  mockedGetRecipe.mockResolvedValue({
    repo: {
      name: "DeepSeekV4-Flash-2x-DGX-Sparks",
      description: "DeepSeek V4 Flash on 2x DGX Sparks",
      htmlUrl: "https://github.com/MiaAI-Lab/DeepSeekV4-Flash-2x-DGX-Sparks",
      stars: 1529,
      pushedAt: "2026-10-04T00:00:00Z",
      language: "Python",
      topics: [],
      defaultBranch: "main",
      archived: false,
      isRecipe: true,
      isDeepSeek: true,
    },
    branch: "main",
    truncated: false,
    readme: "# DeepSeek recipe",
    readmePath: "README.md",
    composeFiles: [{ path: "docker-compose.yml", content: "services:\n  serve: {}\n" }],
    dockerfiles: [],
    envExample: null,
    scripts: ["start.sh"],
  });
  mockedGetScenarios.mockResolvedValue({
    scenarios: [
      { id: "chat-short", kind: "chat", promptTokens: 0, maxTokens: 256 },
      { id: "coding-gen", kind: "coding", promptTokens: 0, maxTokens: 512 },
      { id: "summarize-16k", kind: "summarize", promptTokens: 16384, maxTokens: 512 },
      { id: "summarize-1m", kind: "summarize", promptTokens: 1000000, maxTokens: 2048 },
    ],
    presets: {
      quick: ["chat-short", "coding-gen"],
      standard: ["chat-short", "coding-gen", "summarize-16k"],
      full: ["chat-short", "coding-gen", "summarize-16k", "summarize-1m"],
    },
  });
  mockedGetHf.mockResolvedValue({ configured: false, hint: null });
  mockedSetHf.mockResolvedValue({ configured: true, hint: "…1234" });
  mockedDeploy.mockResolvedValue({
    repo: "DeepSeekV4-Flash-2x-DGX-Sparks",
    composePath: "docker-compose.yml",
    dir: "~/foxdash-recipes/DeepSeekV4-Flash-2x-DGX-Sparks",
    runtime: "docker",
    hfTokenWritten: true,
    durationMs: 4200,
    outputTail: "Container started",
  });
  mockedGet.mockResolvedValue(completedJob());
  mockedStart.mockResolvedValue({
    ...completedJob(),
    benchId: "run-live",
    status: "running",
    results: null,
    progress: { phase: "decode", message: "Decode wave ×2…", elapsedMs: 5000, currentConcurrency: 2, live: { fleetWatts: 180, fabricBps: 3e9, memUsedTotal: 70e9 } },
  });
});

const runButton = (c: HTMLElement) =>
  [...c.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Run cluster test")!;

it("preselects two online nodes and starts a run with them", async () => {
  const runningJob = {
    ...completedJob(),
    benchId: "run-live",
    status: "running",
    results: null,
    progress: { phase: "decode", message: "Decode wave ×2…", elapsedMs: 5000, currentConcurrency: 2, live: { fleetWatts: 180, fabricBps: 3e9, memUsedTotal: 70e9 } },
  };
  mockedStart.mockResolvedValue(runningJob);
  const { container } = render(<ClusterPage sparks={[makeSpark("spark-a"), makeSpark("spark-b")]} />);
  await flush();
  await flush();

  const pressed = [...container.querySelectorAll<HTMLButtonElement>(".cl-chip[aria-pressed='true']")];
  expect(pressed.length).toBeGreaterThanOrEqual(2);
  expect(runButton(container).disabled).toBe(false);
  mockedActive.mockResolvedValue({ job: runningJob });

  act(() => runButton(container).click());
  await flush();
  await flush();

  expect(mockedStart).toHaveBeenCalledTimes(1);
  const arg = mockedStart.mock.calls[0][0];
  expect(arg.nodeIds).toEqual(["spark-a", "spark-b"]);
  expect(arg.endpointSparkId).toBe("spark-a");
  expect(arg.preset).toBe("standard");
  expect(arg.suite).toContain("chat-short");
  expect(arg.suite).toContain("summarize-16k");
  expect(container.textContent).toContain("Decode wave ×2…");
  expect(container.textContent).toContain("180 W");
});

it("loads the latest history run as a report with charts, fabric and samples", async () => {
  const done = completedJob();
  mockedList.mockResolvedValue({
    runs: [
      {
        benchId: done.benchId,
        status: "completed",
        createdAt: done.createdAt,
        finishedAt: done.finishedAt,
        config: done.config,
        error: null,
        headline: { prefillTps: 800, peakDecodeTps: 76, totalCompletionTokens: 1300, energyWh: 2.5, fabricGbps: 171.8 },
      },
    ],
  });
  const { container } = render(<ClusterPage sparks={[makeSpark("spark-a"), makeSpark("spark-b")]} />);
  await flush();
  await flush();
  await flush();

  expect(container.textContent).toContain("Prefill throughput");
  expect(container.textContent).toContain("800 tok/s");
  expect(container.textContent).toContain("171.8 Gbps");
  expect(container.textContent).toContain("cluster answer");
  expect(container.textContent).toContain("ConnectX-7 fabric probe");
  expect(container.textContent).toContain("coding-gen");
  expect(container.textContent).toContain("€0.0011");
});

it("auto-detects the running DeepSeek container on load and pre-selects it for the benchmark", async () => {
  const { container } = render(<ClusterPage sparks={[makeSpark("spark-a"), makeSpark("spark-b")]} />);
  await flush();
  await flush();
  await flush();

  const segBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === "Container (Podman/Docker)"
  )!;
  expect(segBtn.getAttribute("aria-pressed")).toBe("true");
  expect(container.textContent).toContain("summarize-1m 1M");
  expect(container.textContent).toContain("vllm/vllm-openai:deepseek-v4-flash");
  expect(runButton(container).disabled).toBe(false);
});

it("detects a DeepSeek container recipe and runs the test against it", async () => {
  const { container } = render(<ClusterPage sparks={[makeSpark("spark-a"), makeSpark("spark-b")]} />);
  await flush();
  await flush();

  const containerMode = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === "Container (Podman/Docker)"
  )!;
  act(() => containerMode.click());
  await flush();
  await flush();

  expect(mockedListPodman).toHaveBeenCalledWith("spark-a", true);
  expect(container.textContent).toContain("DeepSeek V4 Flash detected");
  expect(container.textContent).toContain("vllm/vllm-openai:deepseek-v4-flash");
  expect(container.textContent).toContain("131,072");
  expect(runButton(container).disabled).toBe(false);

  act(() => runButton(container).click());
  await flush();
  await flush();

  expect(mockedStart).toHaveBeenCalledTimes(1);
  const arg = mockedStart.mock.calls[0][0];
  expect(arg.podmanContainer).toBe("deepseek-v4-flash");
  expect(arg.port).toBe(18000);
  expect(arg.modelId).toBe("DeepSeek-V4-Flash");
  expect(arg.container?.image).toBe("vllm/vllm-openai:deepseek-v4-flash");
});

it("lists MiaAI-Lab recipes, saves the HF token, and deploys behind a confirm", async () => {
  const { container } = render(<ClusterPage sparks={[makeSpark("spark-a"), makeSpark("spark-b")]} />);
  await flush();
  await flush();
  await flush();

  expect(container.textContent).toContain("DeepSeekV4-Flash-2x-DGX-Sparks");
  expect(container.textContent).toContain("DeepSeek");
  expect(container.textContent).toContain("services:");

  const hfInput = container.querySelector<HTMLInputElement>('input[type="password"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(hfInput, "hf_secret9999");
    hfInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
  const saveBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Save token")!;
  act(() => saveBtn.click());
  await flush();
  expect(mockedSetHf).toHaveBeenCalledWith("hf_secret9999");

  const byText = (text: string) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text)!;
  act(() => byText("Deploy").click());
  await flush();
  expect(mockedDeploy).not.toHaveBeenCalled();
  act(() => byText("Confirm deploy").click());
  await flush();
  await flush();
  expect(mockedDeploy).toHaveBeenCalledWith("DeepSeekV4-Flash-2x-DGX-Sparks", {
    sparkId: "spark-a",
    composePath: "docker-compose.yml",
    envExtra: "",
  });
  expect(container.textContent).toContain("Local");
  expect(container.textContent).toContain("foxdash-recipes");
});

it("prints the report through window.print with a dated document title", async () => {
  const done = completedJob();
  mockedList.mockResolvedValue({
    runs: [
      {
        benchId: done.benchId,
        status: "completed",
        createdAt: done.createdAt,
        finishedAt: done.finishedAt,
        config: done.config,
        error: null,
        headline: { prefillTps: 800, peakDecodeTps: 76, totalCompletionTokens: 1300, energyWh: 2.5, fabricGbps: 171.8 },
      },
    ],
  });
  const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});
  try {
    const { container } = render(<ClusterPage sparks={[makeSpark("spark-a"), makeSpark("spark-b")]} />);
    await flush();
    await flush();
    await flush();
    const btn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Print / PDF"
    )!;
    expect(btn).toBeTruthy();
    act(() => btn.click());
    expect(printSpy).toHaveBeenCalledTimes(1);
    expect(document.title).toMatch(/^spark-cluster-report-\d{4}-\d{2}-\d{2}$/);
  } finally {
    printSpy.mockRestore();
  }
});

it("redacts IPs around print when the toggle is on and restores them afterwards", async () => {
  const done = completedJob();
  mockedList.mockResolvedValue({
    runs: [
      {
        benchId: done.benchId,
        status: "completed",
        createdAt: done.createdAt,
        finishedAt: done.finishedAt,
        config: done.config,
        error: null,
        headline: null,
      },
    ],
  });
  const { container } = render(<ClusterPage sparks={[makeSpark("spark-a"), makeSpark("spark-b")]} />);
  await flush();
  await flush();
  await flush();

  const report = container.querySelector(".cl-report")!;
  expect(report.textContent).toContain("10.100.48.2");
  const toggle = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((i) =>
    i.closest("label")?.textContent?.includes("Redact")
  )!;
  act(() => toggle.click());
  await flush();

  act(() => {
    window.dispatchEvent(new Event("beforeprint"));
  });
  expect(report.textContent).not.toContain("10.100.48.2");
  expect(report.textContent).toContain("•••");

  act(() => {
    window.dispatchEvent(new Event("afterprint"));
  });
  expect(report.textContent).toContain("10.100.48.2");
});
