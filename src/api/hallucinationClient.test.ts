import { beforeEach, expect, it, vi } from "vitest";
import {
  cancelHallucinationCheck,
  deleteHallucinationCheck,
  judgePastResponse,
  startHallucinationCheck,
} from "./hallucinationClient";

/**
 * Regression: the local apiFetch forwarded only headers, so every call was a
 * GET — starting a check returned the list shape ({active,last,history}),
 * set it as the viewed check, and the page crashed on rows.length (blank
 * screen). Method and body must reach fetch verbatim, with a JSON
 * content type — without it express.json() drops the body and the server
 * falls back to the first configured port.
 */
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
  vi.stubGlobal("fetch", fetchMock);
});

it("forwards POST method and JSON body when starting a check", async () => {
  await startHallucinationCheck("spark 1", { port: 8888, modelId: "m", set: "known" });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe("/api/sparks/spark%201/hallucination");
  expect(init.method).toBe("POST");
  expect(JSON.parse(String(init.body))).toEqual({ port: 8888, modelId: "m", set: "known" });
  // Without this the string body goes out as text/plain and express.json()
  // on the server silently drops it (port/model/set never arrive).
  expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
});

it("forwards POST when judging a past response", async () => {
  await judgePastResponse({ sparkId: "s1", port: 8888, prompt: "q", response: "r", source: "" });
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe("/api/hallucination/judge");
  expect(init.method).toBe("POST");
  expect(JSON.parse(String(init.body))).toMatchObject({ sparkId: "s1", response: "r" });
});

it("forwards DELETE for cancel and delete", async () => {
  await cancelHallucinationCheck("s1", "c1");
  await deleteHallucinationCheck("s1", "c1");
  expect(fetchMock.mock.calls[0][1].method).toBe("DELETE");
  expect(fetchMock.mock.calls[1][0]).toContain("/history/c1");
  expect(fetchMock.mock.calls[1][1].method).toBe("DELETE");
});
