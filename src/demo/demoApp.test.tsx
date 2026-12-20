import { beforeEach, describe, expect, it, vi } from "vitest";
import { flush, render } from "../testing/render";
import App from "../App";

const mocks = vi.hoisted(() => ({
  fetchSettings: vi.fn(async () => ({})),
  fetchHealth: vi.fn(async () => ({ authMode: "loopback-open", version: "test" })),
  fetchUpdateStatus: vi.fn(async () => ({ enabled: true, currentVersion: "test", latestVersion: null, updateAvailable: null, notes: null, checkedAt: null })),
  fetchSparks: vi.fn(async () => ({ sparks: [] })),
  reorderSparks: vi.fn(),
}));

vi.mock("../hooks/useSnapshot", () => ({
  useSnapshot: () => ({
    sparks: [],
    activeId: "__overview__",
    setActiveId: vi.fn(),
    activeSpark: null,
    connected: true,
    lastValidSnapshotAt: Date.now(),
    snapshotError: null,
    refreshInterval: 2000,
    serverAlerts: [],
    browserOnline: true,
    nextRetryAt: null,
  }),
}));
vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return {
    ...actual,
    fetchSettings: mocks.fetchSettings,
    fetchHealth: mocks.fetchHealth,
    fetchUpdateStatus: mocks.fetchUpdateStatus,
    fetchSparks: mocks.fetchSparks,
    reorderSparks: mocks.reorderSparks,
  };
});

describe("demo mode app", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/demo");
  });

  it("renders the synthetic fleet overview", async () => {
    const { container } = render(<App />);
    await flush();
    expect(container.textContent).toContain("Demo mode");
    expect(container.textContent).toContain("DGX Spark");
    expect(container.textContent).toContain("Mac Studio");
    expect(container.textContent).toContain("Synology NAS");
  });
});
