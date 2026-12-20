import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchEvents } from "../api/client";
import { resetEventMarkersCacheForTests, toEventMarkers, useEventMarkers } from "./useEventMarkers";
import { flush, render } from "../testing/render";
import { act } from "react";

vi.mock("../api/client", () => ({ fetchEvents: vi.fn() }));

const ev = (over: Record<string, unknown>) =>
  ({
    id: 1,
    ts: 1_700_000_000_000,
    type: "bench.decode.finished",
    severity: "success",
    sparkId: "alpha",
    sparkName: "Spark alpha",
    message: "Decode bench finished on Spark alpha: 86 tok/s",
    ...over,
  }) as never;

describe("toEventMarkers", () => {
  it("keeps bench finishes, health alerts, maintenance mutations and Hermes deploys", () => {
    const markers = toEventMarkers([
      ev({ id: 1 }),
      ev({ id: 2, type: "health.thermal" }),
      ev({ id: 3, type: "api.mutation", data: { path: "/api/sparks/alpha/maintenance", method: "POST" } }),
      ev({ id: 4, type: "hermes.update.success" }),
      ev({ id: 5, type: "spark.offline" }),
      ev({ id: 6, type: "api.mutation", data: { path: "/api/settings" } }),
      ev({ id: 7, type: "bench.decode.started" }),
      ev({ id: 8, type: "spark.online" }),
    ]);
    expect(markers.map((m) => [m.id, m.kind])).toEqual([
      [1, "bench"],
      [2, "alert"],
      [3, "maintenance"],
      [4, "deploy"],
      [5, "alert"],
    ]);
  });
});

function Probe() {
  const markers = useEventMarkers();
  return <p>{markers.map((m) => `${m.kind}:${m.message}`).join("|") || "none"}</p>;
}

describe("useEventMarkers", () => {
  beforeEach(() => {
    resetEventMarkersCacheForTests();
    vi.mocked(fetchEvents).mockReset();
  });

  it("fetches once and maps the feed", async () => {
    vi.mocked(fetchEvents).mockResolvedValue([ev({ id: 9 })] as never);
    const { container } = render(<Probe />);
    await flush();
    expect(container.textContent).toContain("bench:Decode bench finished");
    expect(vi.mocked(fetchEvents)).toHaveBeenCalledTimes(1);
  });

  it("resolves to no markers when the feed fails", async () => {
    vi.mocked(fetchEvents).mockRejectedValue(new Error("down"));
    const { container } = render(<Probe />);
    await flush();
    expect(container.textContent).toBe("none");
  });
});
