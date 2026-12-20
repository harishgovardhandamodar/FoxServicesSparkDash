import { describe, expect, it } from "vitest";
import { render } from "../../testing/render";
import { DataStatus } from "./DataStatus";
import { FreshnessStrip, freshnessLevel } from "./FreshnessStrip";

describe("freshnessLevel", () => {
  it("prioritizes errors then stale then live", () => {
    const base = { connected: true, lastValidSnapshotAt: 1000, snapshotError: null, stale: false };
    expect(freshnessLevel(base)).toBe("live");
    expect(freshnessLevel({ ...base, stale: true })).toBe("stale");
    expect(freshnessLevel({ ...base, connected: false, stale: false })).toBe("reconnecting");
    expect(freshnessLevel({ ...base, snapshotError: "bad payload", stale: true })).toBe("error");
    expect(freshnessLevel({ ...base, online: false })).toBe("offline");
  });
});

describe("FreshnessStrip", () => {
  it("shows live state, snapshot age and poll interval", () => {
    const { container } = render(
      <FreshnessStrip
        connected
        lastValidSnapshotAt={10_000}
        snapshotError={null}
        now={25_000}
        stale={false}
        refreshInterval={2_000}
      />
    );
    const root = container.querySelector(".freshness");
    expect(root?.classList.contains("freshness--live")).toBe(true);
    expect(root?.getAttribute("role")).toBe("status");
    expect(root?.getAttribute("aria-live")).toBe("off");
    expect(container.textContent).toContain("Live");
    expect(container.textContent).toContain("Updated 15s ago");
    expect(container.textContent).toContain("Poll every 2s");
  });

  it("keeps the last-data age visible when reconnecting or stale", () => {
    const reconnecting = render(
      <FreshnessStrip
        connected={false}
        lastValidSnapshotAt={10_000}
        snapshotError={null}
        now={100_000}
        stale={false}
        refreshInterval={null}
      />
    ).container;
    expect(reconnecting.querySelector(".freshness--reconnecting")).not.toBeNull();
    expect(reconnecting.textContent).toContain("Reconnecting");
    expect(reconnecting.textContent).toContain("Last data 1m 30s ago");

    const stale = render(
      <FreshnessStrip
        connected
        lastValidSnapshotAt={10_000}
        snapshotError={null}
        now={25_000}
        stale
        refreshInterval={5_000}
      />
    ).container;
    expect(stale.querySelector(".freshness--stale")).not.toBeNull();
    expect(stale.textContent).toContain("Stale");
    expect(stale.textContent).toContain("Last data 15s ago");
    expect(stale.textContent).toContain("Poll every 5s");
  });

  it("shows the offline state and the next retry countdown", () => {
    const offline = render(
      <FreshnessStrip
        connected={false}
        lastValidSnapshotAt={10_000}
        snapshotError={null}
        now={25_000}
        stale={false}
        refreshInterval={2_000}
        online={false}
        nextRetryAt={99_000}
      />
    ).container;
    expect(offline.querySelector(".freshness--offline")).not.toBeNull();
    expect(offline.textContent).toContain("Offline");
    expect(offline.textContent).not.toContain("Next retry");

    const retry = render(
      <FreshnessStrip
        connected={false}
        lastValidSnapshotAt={10_000}
        snapshotError={null}
        now={25_000}
        stale={false}
        refreshInterval={2_000}
        nextRetryAt={27_200}
      />
    ).container;
    expect(retry.querySelector(".freshness--reconnecting")).not.toBeNull();
    expect(retry.textContent).toContain("Next retry in 3s");
  });

  it("shows the error state without an age before the first snapshot", () => {
    const { container } = render(
      <FreshnessStrip
        connected={false}
        lastValidSnapshotAt={null}
        snapshotError="Malformed telemetry"
        now={25_000}
        stale={false}
        refreshInterval={null}
      />
    );
    const root = container.querySelector(".freshness--error");
    expect(root).not.toBeNull();
    expect(root?.getAttribute("title")).toBe("Malformed telemetry");
    expect(container.textContent).toContain("Telemetry error");
    expect(container.textContent).not.toContain("Updated");
  });
});

describe("DataStatus", () => {
  it("marks stale and partial card data with localized badges", () => {
    const stale = render(<DataStatus kind="stale" title="refresh failed" />).container;
    expect(stale.querySelector(".data-status--stale")?.textContent).toBe("Stale");
    expect(stale.querySelector(".data-status")?.getAttribute("title")).toBe("refresh failed");
    const partial = render(<DataStatus kind="partial" />).container;
    expect(partial.querySelector(".data-status--partial")?.textContent).toBe("Partial");
  });
});
