import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDemoSnapshot } from "./useDemoSnapshot";
import { render } from "../testing/render";

function Probe({ enabled }: { enabled: boolean }) {
  const snap = useDemoSnapshot(enabled);
  return (
    <p>
      {snap.sparks.map((s) => s.id).join(",")}|{snap.connected ? "live" : "off"}|{snap.serverAlerts?.length ?? 0}
    </p>
  );
}

describe("useDemoSnapshot", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders the demo fleet and advances ticks on the poll interval", () => {
    const { container } = render(<Probe enabled />);
    expect(container.textContent).toContain("demo-spark,demo-mac,demo-nas,demo-host");
    expect(container.textContent).toContain("live");
    expect(container.textContent).toContain("|2");
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(container.textContent).toContain("demo-spark");
  });

  it("stays inert when disabled", () => {
    const { container } = render(<Probe enabled={false} />);
    expect(container.textContent).toBe("|off|0");
  });
});
