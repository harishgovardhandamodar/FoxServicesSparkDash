import { afterEach, describe, expect, it, vi } from "vitest";
import { onViewParamsChange, readViewParam, readViewParamAllowed, writeViewParams } from "./urlState";

const reset = () => window.history.replaceState(null, "", "/tokens");

describe("url view state", () => {
  afterEach(() => reset());

  it("reads params and validates against an allow-list", () => {
    reset();
    window.history.replaceState(null, "", "/tokens?range=30d&group=model");
    expect(readViewParam("range")).toBe("30d");
    expect(readViewParamAllowed("range", ["7d", "30d"] as const, "7d")).toBe("30d");
    expect(readViewParamAllowed("range", ["7d"] as const, "7d")).toBe("7d");
    expect(readViewParam("missing")).toBeNull();
  });

  it("merges patches without navigating or dropping other params", () => {
    reset();
    window.history.replaceState(null, "", "/tokens?other=keep&range=7d");
    writeViewParams({ range: "30d", q: "hello world" });
    expect(window.location.pathname).toBe("/tokens");
    expect(readViewParam("range")).toBe("30d");
    expect(readViewParam("q")).toBe("hello world");
    expect(readViewParam("other")).toBe("keep");

    writeViewParams({ q: null, range: "" });
    expect(readViewParam("q")).toBeNull();
    expect(readViewParam("range")).toBeNull();
    expect(readViewParam("other")).toBe("keep");
  });

  it("notifies subscribers on popstate and unsubscribes cleanly", () => {
    reset();
    const seen: Array<string | null> = [];
    const off = onViewParamsChange(() => seen.push(readViewParam("range")));
    window.history.replaceState(null, "", "/tokens?range=14d");
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(seen).toEqual(["14d"]);
    off();
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(seen).toEqual(["14d"]);
  });

  it("copies the current absolute URL", async () => {
    reset();
    window.history.replaceState(null, "", "/cost?range=30d&models=a,b");
    const writeText = vi.fn(async (_text: string) => {});
    Object.assign(navigator, { clipboard: { writeText } });
    const { copyViewLink } = await import("./urlState");
    await expect(copyViewLink()).resolves.toBe(true);
    expect(String(writeText.mock.calls[0][0])).toContain("/cost?range=30d&models=a,b");
  });
});
