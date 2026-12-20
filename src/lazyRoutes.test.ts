import { describe, expect, it } from "vitest";
import { OVERVIEW_ID, SHOWCASE_ID, STORAGE_ID, benchId } from "./constants";
import { preloadRouteTarget } from "./lazyRoutes";

describe("lazy route prefetching", () => {
  it("loads the split chunk for split targets and ignores eager pages", async () => {
    expect(preloadRouteTarget(OVERVIEW_ID)).toBeNull();
    expect(preloadRouteTarget("__activity__")).toBeNull();

    const storage = preloadRouteTarget(STORAGE_ID);
    expect(storage).toBeInstanceOf(Promise);
    await storage;

    const showcase = preloadRouteTarget(SHOWCASE_ID);
    expect(showcase).toBeInstanceOf(Promise);
    await showcase;

    const bench = preloadRouteTarget(benchId("decode"));
    expect(bench).toBeInstanceOf(Promise);
    await bench;
  });
});
