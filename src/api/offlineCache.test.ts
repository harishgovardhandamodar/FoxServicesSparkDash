import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchLlmTokenTotals } from "./llmTokenClient";

const CONDITIONAL_KEY = "foxdash.api.cache.v1";
const TOTALS_KEY = "foxdash.llmTotals.cache.v1";

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("persisted conditional cache (offline read-only)", () => {
  it("serves the persisted body when the network is down", async () => {
    const body = { generatedAt: 123, retention: { days: 35, hours: 72 }, firstDay: null, firstHour: null, day: [], hour: [] };
    localStorage.setItem(CONDITIONAL_KEY, JSON.stringify({ "/api/llm-token-totals/history": { etag: '"v1"', body } }));
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }));

    const client = await import("./client");
    await expect(client.fetchTokenHistory()).resolves.toEqual(body);
  });

  it("serves the persisted body on a 5xx, but not on 401", async () => {
    const body = { generatedAt: 123, retention: { days: 35, hours: 72 }, firstDay: null, firstHour: null, day: [], hour: [] };
    localStorage.setItem(CONDITIONAL_KEY, JSON.stringify({ "/api/llm-token-totals/history": { etag: '"v1"', body } }));
    const client = await import("./client");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 503,
        headers: { get: () => null },
        json: async () => ({ error: "down" }),
      }))
    );
    await expect(client.fetchTokenHistory()).resolves.toEqual(body);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 401,
        headers: { get: () => null },
        json: async () => ({ error: "Authentication required" }),
      }))
    );
    await expect(client.fetchTokenHistory()).rejects.toThrow(/Authentication required/);
  });

  it("persists successful conditional responses for the next load", async () => {
    const body = { generatedAt: 9, retention: { days: 35, hours: 72 }, firstDay: null, firstHour: null, day: [], hour: [] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: (name: string) => (name.toLowerCase() === "etag" ? '"v9"' : null) },
        json: async () => body,
      }))
    );
    const client = await import("./client");
    await expect(client.fetchTokenHistory()).resolves.toEqual(body);

    const persisted = JSON.parse(localStorage.getItem(CONDITIONAL_KEY)!) as Record<string, { etag: string }>;
    expect(persisted["/api/llm-token-totals/history"].etag).toBe('"v9"');
  });
});

describe("llm totals cache (offline read-only)", () => {
  it("returns the last successful totals when the network is down", async () => {
    const body = { range: "all", series: [{ sparkId: "s1" }] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, json: async () => body }))
    );
    await expect(fetchLlmTokenTotals()).resolves.toEqual(body);
    expect(JSON.parse(localStorage.getItem(TOTALS_KEY)!)).toEqual({ "/api/llm-token-totals": body });

    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }));
    await expect(fetchLlmTokenTotals()).resolves.toEqual(body);
  });

  it("does not mask a 401 with cached totals", async () => {
    localStorage.setItem(TOTALS_KEY, JSON.stringify({ "/api/llm-token-totals": { range: "all", series: [] } }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 401, statusText: "Unauthorized", json: async () => ({ error: "Authentication required" }) }))
    );
    await expect(fetchLlmTokenTotals()).rejects.toThrow(/Authentication required/);
  });
});
