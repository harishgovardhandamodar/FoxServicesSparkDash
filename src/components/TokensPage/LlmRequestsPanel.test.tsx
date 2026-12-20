import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "../../i18n";
import { flush, render } from "../../testing/render";
import type { LlmRequestRow } from "../../api/llmTokenTypes";
import { LlmRequestsPanel } from "./LlmRequestsPanel";

const { fetchRequests } = vi.hoisted(() => ({ fetchRequests: vi.fn() }));
vi.mock("../../api/llmTokenClient", () => ({ fetchLlmRequests: fetchRequests }));

const row = (over: Partial<LlmRequestRow>): LlmRequestRow => ({
  id: 1, ts: Date.now() - 1000, gateway: "fox-services@axiom-dgx", gatewayLabel: "Fox-services (axiom-dgx:8210)",
  host: "axiom-dgx", servingNodeId: "abc-fox-services-8210", service: "svc-a", model: "model-a",
  originalModel: "model-a", promptTokens: 10, completionTokens: 5, totalTokens: 15,
  durationMs: 250, queueMs: 0, status: "complete", failReason: null, routeReason: "locally",
  requestor: "user", queryType: "chat", requestId: "q-1", piiTotal: 0,
  ...over,
});

beforeEach(async () => {
  fetchRequests.mockReset();
  await act(() => setLocale("en"));
});
afterEach(async () => {
  await act(() => setLocale("en"));
});

it("renders nothing while no gateway is configured", async () => {
  fetchRequests.mockResolvedValue({ enabled: false, gateways: [], requests: [] });
  const { container } = render(<LlmRequestsPanel />);
  await flush();
  expect(container.querySelector(".tk-card")).toBeNull();
});

it("lists requests from both gateways and filters by responsible node", async () => {
  fetchRequests.mockResolvedValue({
    enabled: true,
    gateways: [
      { sourceId: "fox-services@axiom-dgx", label: "Fox-services (axiom-dgx:8210)", host: "axiom-dgx", port: 8210 },
      { sourceId: "fox-services@127.0.0.1", label: "Fox-services (127.0.0.1:8210)", host: "127.0.0.1", port: 8210 },
    ],
    requests: [
      row({ id: 2, model: "model-b", gateway: "fox-services@127.0.0.1", host: "127.0.0.1", gatewayLabel: "Fox-services (127.0.0.1:8210)" }),
      row({ id: 1, model: "model-a" }),
    ],
  });
  const { container } = render(<LlmRequestsPanel />);
  await flush();
  expect(container.textContent).toContain("Recent LLM requests");
  expect(container.textContent).toContain("model-a");
  expect(container.textContent).toContain("model-b");

  const chip = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("axiom-dgx"))!;
  await act(async () => { chip.click(); });
  expect(container.textContent).toContain("model-a");
  expect(container.textContent).not.toContain("model-b");
});
