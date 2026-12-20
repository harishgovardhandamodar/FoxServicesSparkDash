import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { render, flush } from "../../testing/render";
import { setLocale } from "../../i18n";
import { CostPage } from "./CostPage";
import { resetTokenUsageForTests } from "../../api/sharedQueries";
import { fetchLlmTokenTotals } from "../../api/llmTokenClient";
import { fetchModelPrices, fetchModelPricesRefresh } from "../../api/costClient";
import type { LlmTokenSeriesTotals } from "../../api/llmTokenTypes";
import type { TokenHistoryRow } from "../../api/types";
import { bucketKeys } from "../TokensPage/tokenStats";

const history = { hour: [] as TokenHistoryRow[], day: [] as TokenHistoryRow[] };
const pricing = (id: string, provider: string, over: Record<string, unknown> = {}) => ({
  id, provider, mode: "chat",
  inputCostPerToken: 0.0000003, outputCostPerToken: 0.0000125,
  cacheReadCostPerToken: null, cacheWriteCostPerToken: null, maxInputTokens: 1049000, maxOutputTokens: null,
  ...over,
});
vi.mock("../../api/client", () => ({ fetchTokenHistory: vi.fn(async () => history) }));
vi.mock("../../api/llmTokenClient", () => ({ fetchLlmTokenTotals: vi.fn(async () => ({ series: [] })) }));
const catalogPayload = () => ({
  source: "fixture",
  fetchedAt: Date.now() - 2 * 3600_000,
  stale: false,
  refreshEnabled: true,
  models: [
    pricing("unrelated-first-model", "test"),
    pricing("deepseek/deepseek-v4.1-flash", "deepseek"),
    pricing("dashscope/qwen3-max", "dashscope"),
    pricing("claude-sonnet-5", "anthropic"),
    pricing("gpt-6-luna", "openai"),
    pricing("opencode_go/gpt-6-luna", "opencode_go", { mode: "responses" }),
  ],
});
vi.mock("../../api/costClient", () => ({
  fetchModelPrices: vi.fn(async () => catalogPayload()),
  fetchModelPricesRefresh: vi.fn(async () => catalogPayload()),
}));

beforeEach(() => {
  window.history.replaceState(null, "", window.location.pathname);
  resetTokenUsageForTests();
  void setLocale("en");
  localStorage.clear();
  history.hour = [];
  history.day = [];
  vi.mocked(fetchLlmTokenTotals).mockResolvedValue({ series: [] } as unknown as Awaited<ReturnType<typeof fetchLlmTokenTotals>>);
});

it("localizes range phrases and units instead of rendering English range constants", async () => {
  localStorage.setItem("foxdash.cost.model", "unrelated-first-model");
  const { container } = render(<CostPage />);
  await flush();
  await act(() => setLocale("zh-CN"));
  expect(container.textContent).toContain("每 天 费用");
  expect(container.textContent).toContain("最近 7 天 按 unrelated-first-model 标价");
});

/** One day bucket of usage on the day the test runs. */
function dayRow(row: Partial<TokenHistoryRow>): TokenHistoryRow {
  return {
    t: bucketKeys("day", 1, Date.now())[0],
    sparkId: "spark-1",
    port: 8888,
    modelId: "local-model",
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    ...row,
  } as TokenHistoryRow;
}

it("requires an explicit hosted-model choice instead of pricing as the first catalog entry", async () => {
  const { container } = render(<CostPage />);
  await flush();
  expect(container.textContent).toContain("Choose a hosted model");
  expect(container.querySelector(".cp-toggle__price")).toBeNull();
  expect(localStorage.getItem("foxdash.cost.model")).toBeNull();
  act(() => (container.querySelector(".cp-toggle") as HTMLButtonElement).click());
  const first = [...container.querySelectorAll<HTMLButtonElement>(".cp-item")].find(
    (b) => b.querySelector(".cp-item__id")?.textContent === "unrelated-first-model"
  );
  expect(first).not.toBeUndefined();
  act(() => first!.click());
  await flush();
  expect(localStorage.getItem("foxdash.cost.model")).toBe("unrelated-first-model");
  expect(container.textContent).toContain("$0.3 / 1M in · $12.5 / 1M out");
});

it("uses a consistent USD locale for prices and context even with a German browser", async () => {
  const original = Number.prototype.toLocaleString;
  vi.spyOn(Number.prototype, "toLocaleString").mockImplementation(function (this: number, locales, options) {
    return original.call(this, locales ?? "de-DE", options);
  });
  localStorage.setItem("foxdash.cost.model", "unrelated-first-model");
  const { container } = render(<CostPage />);
  await flush();
  expect(container.textContent).toContain("1,049k context");
  expect(container.textContent).toContain("$0.3 / 1M in · $12.5 / 1M out");
});

it("says the cached share is unreported instead of pricing it as a measured zero", async () => {
  // An engine that publishes no cached-prompt counter leaves the split unknown. The
  // tiles used to read "0 of them cached" and "no cache discount published", which
  // looks like a measured cache miss and hides that the whole prompt is billed at the
  // full input rate.
  history.day = [dayRow({ promptTokens: 1_000_000, completionTokens: 1000, cachedTokens: 0, cacheReported: false })];
  localStorage.setItem("foxdash.cost.model", "unrelated-first-model");
  const { container } = render(<CostPage />);
  await flush();
  expect(container.textContent).toContain("this engine reports no cached share");
  expect(container.textContent).toContain("this engine does not report cached prompt tokens");
  expect(container.textContent).not.toContain("0 of them cached");
  expect(container.textContent).not.toContain("no cache discount published");
});

it("filters the model picker by hosted API provider", async () => {
  const { container } = render(<CostPage />);
  await flush();
  act(() => (container.querySelector(".cp-toggle") as HTMLButtonElement).click());
  const chips = [...container.querySelectorAll<HTMLButtonElement>(".cp-provider")];
  expect(chips.map((c) => c.textContent)).toEqual(["All", "DeepSeek", "Qwen", "Anthropic", "OpenAI", "OpenCode"]);
  act(() => chips.find((c) => c.textContent === "OpenCode")!.click());
  const ids = [...container.querySelectorAll(".cp-item__id")].map((n) => n.textContent);
  expect(ids).toEqual(["opencode_go/gpt-6-luna"]);
  act(() => chips.find((c) => c.textContent === "Qwen")!.click());
  expect([...container.querySelectorAll(".cp-item__id")].map((n) => n.textContent)).toEqual(["dashscope/qwen3-max"]);
});

it("prices lifetime token totals including imported Fox-services usage", async () => {
  const series: Partial<LlmTokenSeriesTotals>[] = [
    {
      sparkId: "fox-services@axiom-dgx",
      port: 8210,
      external: true,
      label: "Fox-services (axiom-dgx:8210)",
      models: [
        {
          modelId: "qwen3.8:27b",
          promptTokens: 1_000_000,
          completionTokens: 0,
          cachedTokens: 0,
          cacheReported: false,
          unreportedPromptTokens: 1_000_000,
        } as LlmTokenSeriesTotals["models"][number],
      ],
    },
  ];
  vi.mocked(fetchLlmTokenTotals).mockResolvedValue({ series } as unknown as Awaited<ReturnType<typeof fetchLlmTokenTotals>>);
  localStorage.setItem("foxdash.cost.model", "unrelated-first-model");
  const { container } = render(<CostPage />);
  await flush();
  const allTime = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "All time");
  expect(allTime).not.toBeUndefined();
  act(() => allTime!.click());
  await flush();
  // 1M prompt tokens at $0.30 / 1M = $0.30, even with no retained history rows.
  expect(container.textContent).toContain("$0.30");
  expect(container.textContent).toContain("1M tokens priced");
});

it("keeps the measured cached share when the engine reports one", async () => {
  history.day = [
    dayRow({ promptTokens: 1_000_000, completionTokens: 1000, cachedTokens: 900_000, cacheReported: true }),
  ];
  localStorage.setItem("foxdash.cost.model", "unrelated-first-model");
  const { container } = render(<CostPage />);
  await flush();
  expect(container.textContent).toContain("of them cached");
  expect(container.textContent).not.toContain("reports no cached share");
});

it("shows the catalog source, age, refresh state and covered providers", async () => {
  localStorage.setItem("foxdash.cost.model", "unrelated-first-model");
  const { container } = render(<CostPage />);
  await flush();
  expect(container.textContent).toContain("LiteLLM catalog");
  expect(container.textContent).toMatch(/Catalog age: 2h\./);
  expect(container.textContent).toMatch(/Covers 6 hosted models from:/);
  expect(container.textContent).toContain("OpenAI");
  expect(container.textContent).toContain("OpenCode");
  expect(container.textContent).toContain("Only hosted chat/completion/responses models");
  expect(container.textContent).toContain("refreshed daily");
});

it("refreshes the price catalog in place and keeps the previous copy on failure", async () => {
  localStorage.setItem("foxdash.cost.model", "unrelated-first-model");
  vi.mocked(fetchModelPricesRefresh).mockResolvedValueOnce({
    ...catalogPayload(),
    fetchedAt: Date.now() - 10_000,
    models: [...catalogPayload().models, pricing("mistral-large", "mistral")],
  });
  const { container } = render(<CostPage />);
  await flush();
  const refresh = () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Refresh prices")!;
  act(() => refresh().click());
  await flush();
  expect(fetchModelPricesRefresh).toHaveBeenCalledTimes(1);
  expect(container.textContent).toMatch(/Covers 7 hosted models from:/);
  expect(container.textContent).toContain("mistral");
  expect(container.textContent).toMatch(/Catalog age: 10s\./);

  vi.mocked(fetchModelPricesRefresh).mockRejectedValueOnce(new Error("GitHub down"));
  act(() => refresh().click());
  await flush();
  expect(container.textContent).toContain("Could not refresh the price catalog; showing the previously loaded prices.");
  expect(container.textContent).toContain("GitHub down");
  expect(container.textContent).toMatch(/Covers 7 hosted models from:/);
});

it("disables refresh and explains why when the server has outbound refresh off", async () => {
  localStorage.setItem("foxdash.cost.model", "unrelated-first-model");
  vi.mocked(fetchModelPrices).mockResolvedValueOnce({ ...catalogPayload(), refreshEnabled: false });
  const { container } = render(<CostPage />);
  await flush();
  const refresh = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Refresh prices")!;
  expect(refresh.disabled).toBe(true);
  expect(container.textContent).toContain("Outbound catalog refresh is off on the server");
  expect(container.textContent).toContain("MODEL_PRICES_FETCH=1");
});

it("compares up to four selected models side by side with cheapest delta and monthly projection", async () => {
  history.day = [dayRow({ promptTokens: 1_000_000, completionTokens: 0 })];
  vi.mocked(fetchModelPrices).mockResolvedValueOnce({
    source: "fixture",
    fetchedAt: Date.now(),
    stale: false,
    refreshEnabled: true,
    models: [
      pricing("cheap-model", "test", { inputCostPerToken: 1e-7, outputCostPerToken: 2e-7 }),
      pricing("pricey-model", "test", { inputCostPerToken: 1e-6, outputCostPerToken: 2e-6 }),
    ],
  } as never);
  localStorage.setItem("foxdash.cost.models", JSON.stringify(["pricey-model", "cheap-model"]));
  const { container } = render(<CostPage />);
  await flush();

  expect(container.textContent).toContain("Side-by-side comparison");
  expect(container.textContent).toContain("2 models selected");
  expect(container.textContent).toContain("Cheapest");
  // 1M prompt tokens: pricey $1.00 vs cheap $0.10 over the 7-day range.
  expect(container.textContent).toContain("$1.00");
  expect(container.textContent).toContain("$0.10");
  expect(container.textContent).toContain("+$0.90");
  // Monthly pace over 7 days: $1.00 -> $4.29, $0.10 -> $0.43.
  expect(container.textContent).toContain("$4.29");
  expect(container.textContent).toContain("$0.43");
  expect(JSON.parse(localStorage.getItem("foxdash.cost.models")!)).toEqual(["pricey-model", "cheap-model"]);

  // Toggling a model off in the picker drops the comparison back to single-model.
  act(() => (container.querySelector(".cp-toggle") as HTMLButtonElement).click());
  await flush();
  const pricey = [...container.querySelectorAll<HTMLButtonElement>(".cp-item")].find((b) => b.querySelector(".cp-item__id")?.textContent === "pricey-model")!;
  act(() => pricey.click());
  await flush();
  expect(container.textContent).not.toContain("Side-by-side comparison");
  expect(JSON.parse(localStorage.getItem("foxdash.cost.models")!)).toEqual(["cheap-model"]);
});

it("initializes range and selected models from the URL", async () => {
  window.history.replaceState(null, "", "/cost?range=30d&models=claude-sonnet-5,gpt-6-luna");
  const { container } = render(<CostPage />);
  await flush();
  expect(container.textContent).toContain("Side-by-side comparison");
  expect(container.textContent).toContain("claude-sonnet-5");
  expect(container.textContent).toContain("gpt-6-luna");
  expect(window.location.search).toContain("range=30d");
});
