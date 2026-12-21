import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TokenHistory, TokenHistoryRow } from "../../api/types";
import { setLocale } from "../../i18n";
import { makeSpark } from "../../testing/fixtures";
import { flush, render } from "../../testing/render";
import { bucketKeys } from "./tokenStats";
import { TokensPage } from "./TokensPage";
import { resetTokenUsageForTests } from "../../api/sharedQueries";

const { fetchHistory, fetchTotals, fetchRequests, fetchChart } = vi.hoisted(() => ({ fetchHistory: vi.fn(), fetchTotals: vi.fn(), fetchRequests: vi.fn(), fetchChart: vi.fn() }));
vi.mock("../../api/client", () => ({ fetchTokenHistory: fetchHistory, resetTokenTotals: vi.fn(), fetchTokenChart: fetchChart }));
vi.mock("../../api/llmTokenClient", () => ({ fetchLlmTokenTotals: fetchTotals, fetchLlmRequests: fetchRequests }));

const row = (t: string): TokenHistoryRow => ({
  t, sparkId: "spark-1", port: 8888, modelId: "raw/model:Q4", promptTokens: 1_000,
  completionTokens: 100, cachedTokens: 0, cacheReported: false, unreportedPromptTokens: 1_000,
});
const button = (container: HTMLElement, text: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text)!;

beforeEach(async () => {
  window.history.replaceState(null, "", window.location.pathname);
  localStorage.removeItem("foxdash.range.tokens");
  resetTokenUsageForTests();
  const now = Date.now();
  const history: TokenHistory = {
    generatedAt: now, retention: { days: 35, hours: 72 }, firstDay: null, firstHour: null,
    day: [row(bucketKeys("day", 1, now)[0])], hour: [row(bucketKeys("hour", 1, now)[0])],
  };
  fetchHistory.mockReset().mockResolvedValue(history);
  fetchTotals.mockReset().mockResolvedValue({ range: "all", series: [] });
  fetchRequests.mockReset().mockResolvedValue({ enabled: false, gateways: [], requests: [] });
  fetchChart.mockReset().mockRejectedValue(new Error("no chart endpoint in test"));
  await act(() => setLocale("en"));
});
afterEach(async () => { await act(() => setLocale("en")); });

it("pluralizes comparison and tracked periods without changing the selected window", async () => {
  const now = Date.now();
  fetchHistory.mockResolvedValue({
    generatedAt: now, retention: { days: 35, hours: 72 }, firstDay: null, firstHour: null,
    day: bucketKeys("day", 14, now).map(row), hour: bucketKeys("hour", 48, now).map(row),
  });
  const { container } = render(<TokensPage sparks={[makeSpark()]} />);
  await flush();
  expect(container.textContent).toContain("vs previous 7 days");
  expect(container.textContent).toContain("Over 7 days tracked");
  act(() => button(container, "Last 24 h").click());
  expect(container.textContent).toContain("vs previous 24 hours");
  expect(container.textContent).toContain("Over 24 hours tracked");
  expect(fetchHistory).toHaveBeenCalledTimes(1);
});

it("shows a localized retryable error when loading rejects with a non-Error value", async () => {
  fetchHistory.mockRejectedValueOnce("offline");
  const { container } = render(<TokensPage sparks={[makeSpark()]} />);
  await flush();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not load token history");
  expect(container.querySelector('[role="alert"] button')?.textContent).toBe("Retry");
  expect(fetchHistory).toHaveBeenCalledTimes(1);
});

it("keeps the last loaded data visible behind a stale banner when a refresh fails", async () => {
  const { container } = render(<TokensPage sparks={[makeSpark()]} />);
  await flush();
  expect(container.textContent).toContain("raw/model:Q4");

  fetchHistory.mockRejectedValueOnce(new Error("backend down"));
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  await flush();

  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Showing the last loaded data. Refresh failed: backend down");
  expect(container.textContent).toContain("raw/model:Q4");
});

it("includes OpenCode usage by default and can exclude it from history and lifetime totals", async () => {
  localStorage.clear();
  const now = Date.now();
  const day = bucketKeys("day", 1, now)[0];
  const localRow = { ...row(day), modelId: "local-model" };
  const openCodeRow: TokenHistoryRow = {
    t: day,
    sparkId: "opencode-usage",
    port: 0,
    modelId: "opencode-model",
    promptTokens: 5_000,
    completionTokens: 50,
    cachedTokens: 4_000,
    cacheReported: true,
    unreportedPromptTokens: 0,
  };
  const localSeries = {
    sparkId: "spark-1",
    port: 8888,
    updatedAt: now,
    lastModelId: "local-model",
    totals: {
      promptTokens: 1_000,
      completionTokens: 100,
      cachedTokens: 0,
      cacheReported: false,
      unreportedPromptTokens: 1_000,
    },
    models: [
      {
        modelId: "local-model",
        promptTokens: 1_000,
        completionTokens: 100,
        cachedTokens: 0,
        cacheReported: false,
        unreportedPromptTokens: 1_000,
        lastSeenAt: now,
      },
    ],
  };
  const openCodeSeries = {
    sparkId: "opencode-usage",
    port: 0,
    label: "OpenCode usage (usage.csv)",
    external: true,
    updatedAt: now,
    lastModelId: "opencode-model",
    totals: {
      promptTokens: 5_000,
      completionTokens: 50,
      cachedTokens: 4_000,
      cacheReported: true,
      unreportedPromptTokens: 0,
    },
    models: [
      {
        modelId: "opencode-model",
        promptTokens: 5_000,
        completionTokens: 50,
        cachedTokens: 4_000,
        cacheReported: true,
        unreportedPromptTokens: 0,
        lastSeenAt: now,
      },
    ],
  };
  fetchHistory.mockResolvedValue({
    generatedAt: now,
    retention: { days: 35, hours: 72 },
    firstDay: day,
    firstHour: null,
    day: [localRow, openCodeRow],
    hour: [],
  });
  fetchTotals.mockResolvedValue({ range: "all", series: [localSeries, openCodeSeries] });

  const { container } = render(<TokensPage sparks={[makeSpark()]} />);
  await flush();
  const toggle = container.querySelector<HTMLInputElement>('input[role="switch"]');
  expect(toggle).not.toBeNull();
  expect(toggle!.checked).toBe(true);
  expect(container.textContent).toContain("opencode-model");
  expect(container.textContent).toContain("OpenCode usage (usage.csv)");

  act(() => toggle!.click());
  expect(toggle!.checked).toBe(false);
  expect(container.textContent).not.toContain("opencode-model");
  expect(container.textContent).not.toContain("OpenCode usage (usage.csv)");
  expect(container.textContent).toContain("local-model");
  expect(localStorage.getItem("foxdash.tokens.includeOpenCode")).toBe("0");

  act(() => button(container, "All time").click());
  expect(container.textContent).not.toContain("opencode-model");
  expect(container.textContent).toContain("local-model");

  act(() => toggle!.click());
  expect(toggle!.checked).toBe(true);
  expect(container.textContent).toContain("opencode-model");
  expect(localStorage.getItem("foxdash.tokens.includeOpenCode")).toBe("1");

  localStorage.clear();
});

it("passes the Include OpenCode toggle to the server chart", async () => {
  localStorage.clear();
  const now = Date.now();
  const day = bucketKeys("day", 1, now)[0];
  fetchHistory.mockResolvedValue({
    generatedAt: now,
    retention: { days: 35, hours: 72 },
    firstDay: day,
    firstHour: null,
    day: [
      { ...row(day), modelId: "local-model" },
      { ...row(day), sparkId: "opencode-usage", port: 0, modelId: "opencode-model", promptTokens: 5_000, completionTokens: 50 },
    ],
    hour: [],
  });
  // A server chart that honours the flag, the way the real endpoint now does.
  fetchChart.mockImplementation(async (params: { range: string; groupBy: string; includeOpenCode?: boolean }) => {
    const include = params.includeOpenCode !== false;
    const series = include
      ? [
          { id: "opencode-model", label: "opencode-model", total: 5_050 },
          { id: "local-model", label: "local-model", total: 1_100 },
        ]
      : [{ id: "local-model", label: "local-model", total: 1_100 }];
    return {
      generatedAt: now,
      range: params.range,
      groupBy: params.groupBy,
      unit: "day",
      includeOpenCode: include,
      buckets: [{ key: day, total: include ? 6_150 : 1_100, values: Object.fromEntries(series.map((s) => [s.id, s.total])) }],
      series,
    };
  });

  const { container } = render(<TokensPage sparks={[makeSpark()]} />);
  await flush();
  act(() => button(container, "Model").click());
  await flush();
  const legend = () => container.querySelector(".tk-legend")?.textContent ?? "";
  expect(legend()).toContain("opencode-model");

  const toggle = container.querySelector<HTMLInputElement>('input[role="switch"]')!;
  act(() => toggle.click());
  // The still-loaded included chart must not be reused for the excluded view.
  expect(legend()).not.toContain("opencode-model");
  await flush();
  expect(fetchChart).toHaveBeenCalledWith(expect.objectContaining({ includeOpenCode: false }));
  expect(legend()).not.toContain("opencode-model");
  expect(legend()).toContain("local-model");
  localStorage.clear();
});

it("filters models and endpoints by search and drills into a chart bucket", async () => {
  const { container } = render(<TokensPage sparks={[makeSpark()]} />);
  await flush();
  expect(container.textContent).toContain("raw/model:Q4");

  const search = container.querySelector<HTMLInputElement>('input[aria-label="Search models and endpoints"]')!;
  const type = (v: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, v);
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });

  type("nomatchxyz");
  await flush();
  expect(container.textContent).toContain("No models or endpoints match the current filters.");
  expect(container.textContent).toContain("Matching \u201cnomatchxyz\u201d");

  type("raw/model");
  await flush();
  expect(container.textContent).toContain("raw/model:Q4");

  // Drill into the (only) chart bucket, then toggle it back off.
  const slot = container.querySelector<SVGRectElement>('rect[tabindex="0"]')!;
  act(() => slot.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  await flush();
  expect(container.textContent).toMatch(/Showing .+ only/);
  expect(container.textContent).toContain("raw/model:Q4");
  act(() => slot.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  await flush();
  expect(container.textContent).not.toMatch(/Showing .+ only/);

  const clear = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Clear filters")!;
  act(() => clear.click());
  await flush();
  expect(container.textContent).not.toContain("Matching");
});

it("initializes range and grouping from the URL and keeps them synced", async () => {
  window.history.replaceState(null, "", "/tokens?range=30d&group=spark");
  const { container } = render(<TokensPage sparks={[makeSpark()]} />);
  await flush();
  const pressed = [...container.querySelectorAll<HTMLButtonElement>('div[aria-label="Time range"] button')].find((b) => b.getAttribute("aria-pressed") === "true");
  expect(pressed?.textContent).toBe("30 d");
  const groupPressed = [...container.querySelectorAll<HTMLButtonElement>('div[aria-label="Chart grouping"] button, div[role="group"][aria-label="Group chart by"] button')].find((b) => b.getAttribute("aria-pressed") === "true");
  expect(groupPressed?.textContent).toBe("Spark");
  // Changing the range rewrites the shareable URL.
  act(() => [...container.querySelectorAll<HTMLButtonElement>('div[aria-label="Time range"] button')].find((b) => b.textContent?.trim() === "Last 24 h")!.click());
  await flush();
  expect(window.location.search).toContain("range=24h");
  expect(window.location.search).toContain("group=spark");
});

it("restores view state on Back/Forward (popstate)", async () => {
  const { container } = render(<TokensPage sparks={[makeSpark()]} />);
  await flush();
  window.history.replaceState(null, "", "/tokens?range=14d");
  act(() => {
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await flush();
  const pressed = [...container.querySelectorAll<HTMLButtonElement>('div[aria-label="Time range"] button')].find((b) => b.getAttribute("aria-pressed") === "true");
  expect(pressed?.textContent).toBe("14 d");
});

it("honors a custom date range from the URL", async () => {
  window.history.replaceState(null, "", "/tokens?range=custom&customStart=2026-01-01&customEnd=2026-01-03");
  const { container } = render(<TokensPage sparks={[makeSpark()]} />);
  await flush();
  const pressed = [...container.querySelectorAll<HTMLButtonElement>('div[aria-label="Time range"] button')].find((b) => b.getAttribute("aria-pressed") === "true");
  expect(pressed?.textContent).toBe("Custom");
  const start = container.querySelector<HTMLInputElement>('input[aria-label="Start"]')!;
  expect(start.value).toBe("2026-01-01");
});
