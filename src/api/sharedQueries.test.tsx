import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchTokenHistory } from "./client";
import { fetchLlmTokenTotals } from "./llmTokenClient";
import { resetTokenUsageForTests, useTokenUsage } from "./sharedQueries";
import { cleanupRenders, flush, render } from "../testing/render";
import { bucketKeys } from "../components/TokensPage/tokenStats";

vi.mock("./client", () => ({ fetchTokenHistory: vi.fn() }));
vi.mock("./llmTokenClient", () => ({ fetchLlmTokenTotals: vi.fn() }));

function historyFixture() {
  const now = Date.now();
  const t = bucketKeys("day", 1, now)[0];
  return {
    generatedAt: now,
    retention: { days: 35, hours: 72 },
    firstDay: null,
    firstHour: null,
    day: [{ t, sparkId: "s1", port: 8888, modelId: "m1", promptTokens: 100, completionTokens: 10, cachedTokens: 0, cacheReported: false, unreportedPromptTokens: 100 }],
    hour: [],
  };
}

function Consumer({ label }: { label: string }) {
  const { data, error, refresh } = useTokenUsage();
  return (
    <div>
      <span>{label}:{data ? `rows=${data.history.day.length}` : "none"}</span>
      <span>{error ? `error=${error.message ?? "unknown"}` : "ok"}</span>
      <button type="button" onClick={() => refresh()}>
        refresh-{label}
      </button>
    </div>
  );
}

describe("useTokenUsage shared query", () => {
  beforeEach(() => {
    cleanupRenders();
    resetTokenUsageForTests();
    vi.mocked(fetchTokenHistory).mockReset().mockResolvedValue(historyFixture() as never);
    vi.mocked(fetchLlmTokenTotals).mockReset().mockResolvedValue({ series: [] } as never);
  });

  it("deduplicates concurrent subscribers onto one fetch", async () => {
    const { container } = render(
      <div>
        <Consumer label="a" />
        <Consumer label="b" />
      </div>
    );
    await flush();
    expect(vi.mocked(fetchTokenHistory)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetchLlmTokenTotals)).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("a:rows=1");
    expect(container.textContent).toContain("b:rows=1");
  });

  it("serves the cached snapshot to a remount without refetching, then refresh revalidates", async () => {
    const first = render(<Consumer label="a" />);
    await flush();
    expect(first.container.textContent).toContain("a:rows=1");
    cleanupRenders();

    const second = render(<Consumer label="b" />);
    // Cached data is there synchronously; freshness window suppresses a refetch.
    expect(second.container.textContent).toContain("b:rows=1");
    await flush();
    expect(vi.mocked(fetchTokenHistory)).toHaveBeenCalledTimes(1);

    act(() => [...second.container.querySelectorAll("button")].find((b) => b.textContent === "refresh-b")!.click());
    await flush();
    expect(vi.mocked(fetchTokenHistory)).toHaveBeenCalledTimes(2);
  });

  it("keeps last data visible when a refresh fails", async () => {
    const { container } = render(<Consumer label="a" />);
    await flush();
    expect(container.textContent).toContain("a:rows=1");

    vi.mocked(fetchTokenHistory).mockRejectedValueOnce(new Error("backend down"));
    act(() => [...container.querySelectorAll("button")].find((b) => b.textContent === "refresh-a")!.click());
    await flush();

    expect(container.textContent).toContain("a:rows=1");
    expect(container.textContent).toContain("error=backend down");
  });
});
