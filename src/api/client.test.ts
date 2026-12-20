import { afterEach, describe, expect, it, vi } from "vitest";

// client.ts reads the token when the module loads, so each case stores (or
// clears) it first and imports a fresh copy of the module.
async function loadClient() {
  vi.resetModules();
  return import("./client");
}

describe("fetchInferenceActivity", () => {
  afterEach(() => { localStorage.removeItem("foxdashToken"); vi.unstubAllGlobals(); });
  it("uses the ordinary authenticated dashboard GET without sending an inference key", async () => {
    localStorage.setItem("foxdashToken", "dashboard-token");
    const payload = { enabled: false, available: false, labels: [], active: [], recent: [] };
    const fetchMock = vi.fn().mockResolvedValue(Response.json(payload));
    vi.stubGlobal("fetch", fetchMock);
    const { fetchInferenceActivity } = await loadClient();
    expect(await fetchInferenceActivity()).toEqual(payload);
    expect(fetchMock).toHaveBeenCalledWith("/api/inference/activity", { headers: { Authorization: "Bearer dashboard-token" } });
  });
});

describe("cancelShowcaseBeacon", () => {
  afterEach(() => {
    localStorage.removeItem("foxdashToken");
    vi.unstubAllGlobals();
  });

  it("sends the stored access token with the keepalive DELETE", async () => {
    localStorage.setItem("foxdashToken", "s3cret");
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { cancelShowcaseBeacon } = await loadClient();

    cancelShowcaseBeacon("spark 1", "sess/42");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/sparks/spark%201/llm/showcase/sess%2F42");
    expect(init).toMatchObject({ method: "DELETE", keepalive: true });
    expect(init.headers).toEqual({ Authorization: "Bearer s3cret" });
  });

  it("sends no Authorization header when no token is stored", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { cancelShowcaseBeacon } = await loadClient();

    cancelShowcaseBeacon("spark-1", "abc");

    const [, init] = fetchMock.mock.calls[0];
    expect(init).toMatchObject({ method: "DELETE", keepalive: true });
    expect(init.headers).not.toHaveProperty("Authorization");
  });

  it("swallows a rejected request so unload handlers never throw", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    const { cancelShowcaseBeacon } = await loadClient();

    expect(() => cancelShowcaseBeacon("spark-1", "abc")).not.toThrow();
    await Promise.resolve();
  });
});

describe("conditional history requests", () => {
  afterEach(() => { localStorage.removeItem("foxdashToken"); vi.unstubAllGlobals(); });

  it("revalidates history with If-None-Match, reuses the cached body on 304 and refreshes on a new ETag", async () => {
    localStorage.setItem("foxdashToken", "dashboard-token");
    const first = { daily: [{ date: "2026-12-19" }], hourly: [] };
    const second = { daily: [{ date: "2026-12-20" }], hourly: [] };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(first, { headers: { ETag: 'W/"v1"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(Response.json(second, { headers: { ETag: 'W/"v2"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    vi.stubGlobal("fetch", fetchMock);
    const { fetchTokenHistory } = await loadClient();

    expect(await fetchTokenHistory()).toEqual(first);
    expect(await fetchTokenHistory()).toEqual(first);
    expect(await fetchTokenHistory()).toEqual(second);
    expect(await fetchTokenHistory()).toEqual(second);

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[0]).toEqual([
      "/api/llm-token-totals/history",
      { headers: { Authorization: "Bearer dashboard-token" } },
    ]);
    expect(fetchMock.mock.calls[1][1].headers).toEqual({
      "If-None-Match": 'W/"v1"',
      Authorization: "Bearer dashboard-token",
    });
    expect(fetchMock.mock.calls[2][1].headers).toEqual({
      "If-None-Match": 'W/"v1"',
      Authorization: "Bearer dashboard-token",
    });
    expect(fetchMock.mock.calls[3][1].headers).toEqual({
      "If-None-Match": 'W/"v2"',
      Authorization: "Bearer dashboard-token",
    });
  });

  it("caches each history URL independently and skips validators when the server sends no ETag", async () => {
    const energy = { hourly: [], nodes: [] };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ t: [1], u: [2], c: [3], p: [4] }, { headers: { ETag: 'W/"gpu-1"' } }))
      .mockResolvedValueOnce(Response.json({ t: [1], u: [2], c: [3], p: [4] }))
      .mockResolvedValueOnce(Response.json(energy))
      .mockResolvedValueOnce(Response.json({ ...energy, hourly: [1] }));
    vi.stubGlobal("fetch", fetchMock);
    const { getGpuHistory, fetchEnergyHistory } = await loadClient();

    expect(await getGpuHistory("spark a", 3600_000)).toEqual({ t: [1], u: [2], c: [3], p: [4] });
    expect(await getGpuHistory("spark a", 3600_000)).toEqual({ t: [1], u: [2], c: [3], p: [4] });
    expect(await fetchEnergyHistory()).toEqual(energy);
    expect(await fetchEnergyHistory()).toEqual({ ...energy, hourly: [1] });

    expect(fetchMock.mock.calls[0][0]).toBe("/api/sparks/spark%20a/gpu-history?windowMs=3600000");
    expect(fetchMock.mock.calls[0][1].headers).toEqual({});
    expect(fetchMock.mock.calls[1][1].headers).toEqual({ "If-None-Match": 'W/"gpu-1"' });
    expect(fetchMock.mock.calls[2][1].headers).toEqual({});
    expect(fetchMock.mock.calls[3][1].headers).toEqual({});
  });

  it("still surfaces API errors for conditional requests", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "history unavailable" }, { status: 503 })));
    const { fetchEnergyHistory } = await loadClient();
    await expect(fetchEnergyHistory()).rejects.toMatchObject({ message: "history unavailable", status: 503 });
  });
});

describe("Mac runtime control transport", () => {
  afterEach(() => { localStorage.removeItem("foxdashToken"); vi.unstubAllGlobals(); });

  it("marks a lost submission response as unresolved without replaying", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);
    const { stopMacRuntime } = await loadClient();
    expect(await stopMacRuntime("mac", "splash-thinkingcap")).toMatchObject({ state: "unavailable", transportError: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("preserves an accepted operation and treats an unreadable response as unresolved", async () => {
    const operation = { id: "accepted-id", state: "running", action: "start", runtime: "splash-thinkingcap" };
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ state: "ready", busy: true, operation, serving: [], targets: [] }, { status: 202 }))
      .mockResolvedValueOnce(new Response("truncated", { status: 202 }))
      .mockResolvedValueOnce(Response.json({}, { status: 202 })));
    const { startMacRuntime } = await loadClient();
    expect(await startMacRuntime("mac", "splash-thinkingcap")).toMatchObject({ state: "ready", busy: true, operation });
    expect(await startMacRuntime("mac", "splash-thinkingcap")).toMatchObject({ state: "unavailable", transportError: true });
    expect(await startMacRuntime("mac", "splash-thinkingcap")).toMatchObject({ state: "unavailable", transportError: true });
  });

  it("keeps a definite refusal distinct from a transport failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ state: "denied", reason: "permission denied" }, { status: 403 })));
    const { startMacRuntime } = await loadClient();
    const result = await startMacRuntime("mac", "splash-thinkingcap");
    expect(result.state).toBe("denied");
    expect(result.transportError).not.toBe(true);
  });
});
