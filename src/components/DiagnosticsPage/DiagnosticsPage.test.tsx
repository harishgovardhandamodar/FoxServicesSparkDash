import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiagnosticsPage } from "./DiagnosticsPage";
import { fetchDiagnostics, type Diagnostics } from "../../api/diagnosticsClient";
import { flush, render } from "../../testing/render";

vi.mock("../../api/diagnosticsClient", () => ({ fetchDiagnostics: vi.fn() }));

const now = Date.now();
const FIXTURE: Diagnostics = {
  generatedAt: now,
  version: "2.91.0",
  process: {
    pid: 1234,
    uptimeSeconds: 3661,
    nodeVersion: "v22.23.2",
    platform: "linux",
    arch: "arm64",
    memory: { rssBytes: 100 * 1024 * 1024, heapUsedBytes: 40 * 1024 * 1024, heapTotalBytes: 80 * 1024 * 1024 },
  },
  eventLoop: { meanMs: 0.4, p50Ms: 0.1, p99Ms: 2.5, maxMs: 9 },
  collectors: [
    {
      sparkId: "s1",
      name: "Spark One",
      online: true,
      domains: {
        gpu: {
          status: "ok",
          lastPollAt: now - 2_000,
          lastSuccessAt: now - 2_000,
          lastDurationMs: 120,
          lastDurationAt: now - 2_000,
          lastError: null,
          pollIntervalMs: 2000,
        },
        cpu: {
          status: "error",
          lastPollAt: now - 60_000,
          lastSuccessAt: now - 3_600_000,
          lastDurationMs: 30_000,
          lastDurationAt: now - 60_000,
          lastError: { message: "ssh timed out", at: now - 60_000 },
          pollIntervalMs: 2000,
        },
      },
    },
  ],
  stateFiles: [
    { label: "sparks", name: "sparks.json", exists: true, bytes: 2048, modifiedAt: now - 5000, },
    { label: "settings", name: "settings.json", exists: false, bytes: null, modifiedAt: null },
  ],
  stateTotalBytes: 2048,
  writeFailures: [{ name: "settings.json", message: "EACCES: permission denied, open './x.tmp'", at: now - 1000 }],
};

const buttonByText = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text)!;

describe("DiagnosticsPage", () => {
  beforeEach(() => {
    vi.mocked(fetchDiagnostics).mockReset().mockResolvedValue(FIXTURE);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders process, event-loop, collector and state-file sections from the snapshot", async () => {
    const { container } = render(<DiagnosticsPage />);
    await flush();

    expect(container.textContent).toContain("2.91.0");
    expect(container.textContent).toContain("v22.23.2");
    expect(container.textContent).toContain("linux/arm64");
    expect(container.textContent).toContain("Event-loop lag");
    expect(container.textContent).toContain("2.5 ms");
    expect(container.textContent).toContain("Spark One");
    expect(container.textContent).toContain("online");
    expect(container.textContent).toContain("GPU");
    expect(container.textContent).toContain("OK");
    expect(container.textContent).toContain("Failed");
    expect(container.textContent).toContain("ssh timed out");
    expect(container.textContent).toContain("sparks.json");
    expect(container.textContent).toContain("(missing)");
    expect(container.textContent).toContain("Total");
    expect(container.textContent).toContain("Recent write failures");
    expect(container.textContent).toContain("EACCES: permission denied");
  });

  it("copies the full snapshot as JSON", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.assign(navigator, { clipboard: { writeText } });
    const { container } = render(<DiagnosticsPage />);
    await flush();

    act(() => buttonByText(container, "Copy JSON").click());
    await flush();

    expect(writeText).toHaveBeenCalledOnce();
    const copied = JSON.parse(String(writeText.mock.calls[0][0]));
    expect(copied.version).toBe("2.91.0");
    expect(copied.collectors[0].domains.cpu.lastError.message).toBe("ssh timed out");
    expect(container.textContent).toContain("Copied");
  });

  it("shows a retryable error and keeps the last snapshot when a refresh fails", async () => {
    const { container } = render(<DiagnosticsPage />);
    await flush();
    expect(container.textContent).toContain("Spark One");

    vi.mocked(fetchDiagnostics).mockRejectedValueOnce(new Error("backend down"));
    act(() => buttonByText(container, "Refresh").click());
    await flush();

    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("Could not load diagnostics: backend down");
    // The previous snapshot stays visible behind the banner.
    expect(container.textContent).toContain("Spark One");
    expect(container.textContent).toContain("ssh timed out");
  });

  it("shows an error state when the first load fails", async () => {
    vi.mocked(fetchDiagnostics).mockRejectedValueOnce(new Error("backend down"));
    const { container } = render(<DiagnosticsPage />);
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("backend down");
    expect(container.querySelector('[role="alert"] button')?.textContent).toBe("Retry");
  });
});
