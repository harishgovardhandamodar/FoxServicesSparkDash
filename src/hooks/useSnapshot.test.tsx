import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetStore, getMetricHistorySamples } from "./metricsStore";
import { useSnapshot, reconnectDelay, readCachedSnapshot, SNAPSHOT_CACHE_KEY } from "./useSnapshot";
import { makeSpark } from "../testing/fixtures";
import { onAuthRequired, setToken } from "../api/authToken";
import { flush, render } from "../testing/render";

class MockSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static instances: MockSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    MockSocket.instances.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  emit(data: unknown) {
    this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) });
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

function Probe() {
  const snapshot = useSnapshot();
  return (
    <pre data-testid="probe">
      {JSON.stringify({
        connected: snapshot.connected,
        error: snapshot.snapshotError,
        last: snapshot.lastValidSnapshotAt,
        count: snapshot.sparks.length,
        alerts: snapshot.serverAlerts?.map((a) => a.key) ?? null,
        online: snapshot.browserOnline,
        retry: snapshot.nextRetryAt,
      })}
    </pre>
  );
}

function readProbe() {
  return JSON.parse(document.querySelector("[data-testid=probe]")!.textContent || "{}");
}

describe("reconnectDelay", () => {
  it("grows exponentially with bounded jitter and a 30 s cap", () => {
    expect(reconnectDelay(0, 0)).toBe(750);
    expect(reconnectDelay(0, 0.5)).toBe(1000);
    expect(reconnectDelay(0, 1)).toBe(1250);
    expect(reconnectDelay(1, 0.5)).toBe(2000);
    expect(reconnectDelay(2, 0.5)).toBe(4000);
    expect(reconnectDelay(4, 1)).toBe(20_000);
    expect(reconnectDelay(5, 0.5)).toBe(30_000);
    expect(reconnectDelay(20, 1)).toBe(30_000);
    // Junk random is treated as the neutral midpoint.
    expect(reconnectDelay(0, Number.NaN)).toBe(1000);
  });
});

describe("useSnapshot connection lifecycle", () => {
  beforeEach(() => {
    localStorage.removeItem("foxdash.snapshot.cache.v1");
    _resetStore();
    MockSocket.instances = [];
    vi.stubGlobal("WebSocket", MockSocket);
    vi.useFakeTimers();
    vi.setSystemTime(50_000);
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { protocol: "http:", host: "localhost:5555" },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.removeItem("foxdashToken");
    localStorage.removeItem("foxdash.snapshot.cache.v1");
  });

  it("stays disconnected until a valid snapshot, then recovers after disconnect and malformed data", async () => {
    render(<Probe />);
    const socket = MockSocket.instances[0];
    act(() => socket.open());
    await flush();
    expect(readProbe().connected).toBe(false);

    act(() => socket.emit({
      type: "snapshot",
      generatedAt: 50_000,
      refreshInterval: 2000,
      sparks: [makeSpark("alpha")],
    }));
    await flush();
    expect(readProbe()).toMatchObject({ connected: true, count: 1, error: null, last: 50_000 });
    expect(getMetricHistorySamples("alpha", "gpu.usage")[0]).toEqual({ at: 50_000, value: 42 });

    act(() => socket.close());
    await flush();
    expect(readProbe().connected).toBe(false);
    expect(readProbe().count).toBe(1);

    act(() => vi.advanceTimersByTime(2000));
    const next = MockSocket.instances[1];
    act(() => next.open());
    act(() => next.emit("not-json"));
    await flush();
    expect(readProbe().error).toContain("malformed");
    expect(readProbe().connected).toBe(false);

    act(() => next.emit({ type: "snapshot", generatedAt: 51_000, refreshInterval: 2000, sparks: [makeSpark("alpha")] }));
    await flush();
    expect(readProbe()).toMatchObject({ connected: true, error: null });
    expect(readProbe().last).toBeGreaterThanOrEqual(50_000);
  });

  it("exposes the server's alerts only while the snapshot carries them", async () => {
    render(<Probe />);
    const socket = MockSocket.instances[0];
    act(() => socket.open());
    act(() => socket.emit({ type: "snapshot", refreshInterval: 2000, sparks: [makeSpark("alpha")] }));
    await flush();
    expect(readProbe().alerts).toBeNull();
    const alert = { key: "alpha:thermal", ruleId: "thermal", ruleName: "GPU temperature", unitId: "alpha", unitName: "A", severity: "warning", state: "firing", label: "GPU is running hot", summary: "86°C", startsAt: 1, firingAt: 1 };
    act(() => socket.emit({ type: "snapshot", refreshInterval: 2000, sparks: [makeSpark("alpha")], alerts: { active: [alert] } }));
    await flush();
    expect(readProbe().alerts).toEqual(["alpha:thermal"]);
    act(() => socket.emit({ type: "snapshot", refreshInterval: 2000, sparks: [makeSpark("alpha")] }));
    await flush();
    expect(readProbe().alerts).toBeNull();
  });

  it("reconnects with the new ?token= as soon as a token is saved", async () => {
    render(<Probe />);
    const first = MockSocket.instances[0];
    expect(first.url).toBe("ws://localhost:5555/ws");

    act(() => setToken("a b/c"));
    expect(MockSocket.instances).toHaveLength(2);
    expect(MockSocket.instances[1].url).toBe("ws://localhost:5555/ws?token=a%20b%2Fc");
    // The replaced socket must not schedule a second reconnect of its own.
    act(() => first.close());
    act(() => vi.advanceTimersByTime(5000));
    expect(MockSocket.instances).toHaveLength(2);
  });

  it("backs off exponentially across failed reconnect attempts and resets after a valid snapshot", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    render(<Probe />);
    const first = MockSocket.instances[0];
    act(() => first.open());
    act(() => first.emit({ type: "snapshot", generatedAt: 50_000, refreshInterval: 2000, sparks: [makeSpark("alpha")] }));
    await flush();

    act(() => first.close());
    await flush();
    // Attempt 0: base 1000 ms ± jitter (500 -> exactly 1000 ms).
    expect(readProbe().retry).toBe(51_000);
    act(() => vi.advanceTimersByTime(999));
    expect(MockSocket.instances).toHaveLength(1);
    act(() => vi.advanceTimersByTime(1));
    expect(MockSocket.instances).toHaveLength(2);
    expect(readProbe().retry).toBeNull();

    // Attempt 1 after another failed socket: 2000 ms.
    act(() => MockSocket.instances[1].close());
    await flush();
    expect(readProbe().retry).toBe(53_000);
    act(() => vi.advanceTimersByTime(1999));
    expect(MockSocket.instances).toHaveLength(2);
    act(() => vi.advanceTimersByTime(1));
    expect(MockSocket.instances).toHaveLength(3);

    // A valid snapshot resets the attempt counter back to the base delay.
    const third = MockSocket.instances[2];
    act(() => third.open());
    act(() => third.emit({ type: "snapshot", generatedAt: 53_000, refreshInterval: 2000, sparks: [makeSpark("alpha")] }));
    await flush();
    act(() => third.close());
    await flush();
    expect(readProbe().retry).toBe(54_000);
  });

  it("pauses reconnecting while offline and retries immediately on the online event", async () => {
    render(<Probe />);
    const first = MockSocket.instances[0];
    act(() => first.open());
    act(() => first.emit({ type: "snapshot", generatedAt: 50_000, refreshInterval: 2000, sparks: [makeSpark("alpha")] }));
    await flush();
    expect(readProbe()).toMatchObject({ online: true, connected: true });

    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    await flush();
    expect(readProbe()).toMatchObject({ online: false, connected: false, retry: null });
    act(() => vi.advanceTimersByTime(60_000));
    expect(MockSocket.instances).toHaveLength(1);

    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await flush();
    expect(readProbe().online).toBe(true);
    expect(MockSocket.instances).toHaveLength(2);
  });

  it("asks for a token once when the server refuses the socket for it", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ tokenRequired: true, authenticated: false }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);
    const reasons: string[] = [];
    const off = onAuthRequired((r) => reasons.push(r));
    try {
      render(<Probe />);
      act(() => MockSocket.instances[0].close());
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith("/api/auth/status", { headers: {} });
      expect(reasons).toEqual(["rejected"]);

      // Retries with the same (missing) token do not re-ask every 2 seconds.
      act(() => vi.advanceTimersByTime(2000));
      act(() => MockSocket.instances[1].close());
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it("does not prompt when the socket drops for another reason", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ tokenRequired: false, authenticated: true }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);
    const reasons: string[] = [];
    const off = onAuthRequired((r) => reasons.push(r));
    try {
      render(<Probe />);
      act(() => MockSocket.instances[0].close());
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(reasons).toEqual([]);
    } finally {
      off();
    }
  });

  it("hydrates from the persisted snapshot before the socket answers", async () => {
    localStorage.setItem(
      SNAPSHOT_CACHE_KEY,
      JSON.stringify({
        savedAt: 40_000,
        sparks: [makeSpark("cached-1")],
        alerts: null,
        generatedAt: 39_000,
        refreshInterval: 2000,
      })
    );
    render(<Probe />);
    await flush();
    const probe = readProbe();
    expect(probe.count).toBe(1);
    expect(probe.last).toBe(40_000);
    expect(probe.connected).toBe(false);
  });

  it("persists valid snapshots and throttles repeat writes", async () => {
    render(<Probe />);
    const socket = () => MockSocket.instances[MockSocket.instances.length - 1];
    act(() => socket().open());
    act(() => socket().emit({ type: "snapshot", generatedAt: 49_500, refreshInterval: 2000, sparks: [makeSpark("live-1")] }));
    await flush();
    let cached = readCachedSnapshot();
    expect(cached?.sparks.map((sp) => sp.id)).toEqual(["live-1"]);
    expect(cached?.savedAt).toBe(50_000);

    // A second snapshot inside the persist window does not rewrite the cache.
    act(() => socket().emit({ type: "snapshot", generatedAt: 49_900, refreshInterval: 2000, sparks: [makeSpark("live-2")] }));
    await flush();
    cached = readCachedSnapshot();
    expect(cached?.sparks.map((sp) => sp.id)).toEqual(["live-1"]);
  });
});
