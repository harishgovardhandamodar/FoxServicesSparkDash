import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { StackedBarChart, type BarBucket } from "./StackedBarChart";
import { render } from "../../testing/render";

vi.mock("./useElementWidth", () => ({ useElementWidth: () => [() => undefined, 400] }));

const buckets: BarBucket[] = [0, 1, 2].map((i) => ({ key: String(i), label: `${i}:00`, title: `Hour ${i}`, values: { a: [1, 2, 1.5][i] } }));
const series = [{ id: "a", label: "A", color: "red" }];

describe("StackedBarChart line", () => {
  it("draws no line or right axis without one", () => {
    const { container } = render(<StackedBarChart buckets={buckets} series={series} format={String} ariaLabel="energy" />);
    expect(container.querySelectorAll("path")).toHaveLength(0);
    expect([...container.querySelectorAll("text")].some((t) => t.textContent?.startsWith("$"))).toBe(false);
  });

  it("draws the line on its own right-hand axis, with a gap for a missing value, and lists it on hover", () => {
    const { container } = render(
      <StackedBarChart
        buckets={buckets}
        series={series}
        format={String}
        unit="kWh"
        ariaLabel="energy"
        line={{ label: "Cost", color: "gold", values: [0.3, 0.6, null], format: (v) => `$${v.toFixed(2)}`, detail: (i) => `Price ${i}` }}
      />
    );
    expect(container.querySelectorAll("path")).toHaveLength(1);
    const rightTicks = [...container.querySelectorAll("text")].filter((t) => t.getAttribute("text-anchor") === "start");
    expect(rightTicks.length).toBeGreaterThan(1);
    expect(rightTicks.every((t) => t.textContent?.startsWith("$"))).toBe(true);
    const hit = container.querySelectorAll("rect[tabindex]")[1] as SVGRectElement;
    act(() => hit.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    const tip = container.querySelector(".chart__tip")!;
    expect(tip.textContent).toContain("Cost$0.60");
    expect(tip.textContent).toContain("Price 1");
  });
});
describe("StackedBarChart keyboard navigation", () => {
  const slots = (container: HTMLElement) => [...container.querySelectorAll<SVGRectElement>("rect[tabindex]")];
  const key = (el: Element, k: string) =>
    act(() => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
    });

  it("roves tab focus with Arrow/Home/End and clears the tooltip with Escape", () => {
    const { container } = render(<StackedBarChart buckets={buckets} series={series} format={String} ariaLabel="energy" />);
    const all = slots(container);
    expect(all).toHaveLength(3);
    // Only the first bucket is in the tab order.
    expect(all.map((r) => r.getAttribute("tabindex"))).toEqual(["0", "-1", "-1"]);

    act(() => all[0].focus());
    expect(container.querySelector(".chart__tip")?.textContent).toContain("Hour 0");

    key(document.activeElement!, "ArrowRight");
    expect(document.activeElement).toBe(all[1]);
    expect(container.querySelector(".chart__tip")?.textContent).toContain("Hour 1");
    expect(all.map((r) => r.getAttribute("tabindex"))).toEqual(["-1", "0", "-1"]);

    key(document.activeElement!, "End");
    expect(document.activeElement).toBe(all[2]);
    expect(container.querySelector(".chart__tip")?.textContent).toContain("Hour 2");

    key(document.activeElement!, "Home");
    expect(document.activeElement).toBe(all[0]);

    key(document.activeElement!, "Escape");
    expect(container.querySelector(".chart__tip")).toBeNull();
    // The roving stop stays on the last focused bucket.
    expect(all[0].getAttribute("tabindex")).toBe("0");
  });

  it("activates the focused bucket with Enter when a click handler is given", () => {
    const onBucketClick = vi.fn();
    const { container } = render(
      <StackedBarChart buckets={buckets} series={series} format={String} ariaLabel="energy" onBucketClick={onBucketClick} />
    );
    const all = slots(container);
    act(() => all[1].focus());
    key(document.activeElement!, "Enter");
    expect(onBucketClick).toHaveBeenCalledWith(buckets[1]);
  });

  it("exposes the chart data as a screen-reader table", () => {
    const { container } = render(
      <StackedBarChart
        buckets={buckets}
        series={[...series, { id: "b", label: "B", color: "blue" }]}
        format={String}
        unit="kWh"
        totalLabel="Total"
        ariaLabel="energy"
      />
    );
    const table = container.querySelector("table.sr-only")!;
    expect(table.querySelector("caption")?.textContent).toBe("energy");
    const rows = [...table.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(3);
    expect(rows[1].textContent).toContain("Hour 1");
    expect(rows[1].textContent).toContain("2"); // series a value, missing b reads 0
    expect(rows[1].textContent).toContain("2 kWh"); // total with unit
    const heads = [...table.querySelectorAll("thead th")].map((th) => th.textContent);
    expect(heads).toEqual(["", "A", "B", "Total"]);
  });
});

describe("StackedBarChart tap-to-pin", () => {
  const slots = (container: HTMLElement) => [...container.querySelectorAll<SVGRectElement>("rect[tabindex]")];

  it("pins a bucket tooltip on click until tapped again", () => {
    const { container } = render(<StackedBarChart buckets={buckets} series={series} format={String} ariaLabel="energy" />);
    const all = slots(container);

    act(() => all[1].dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(container.querySelector(".chart__tip")?.textContent).toContain("Hour 1");

    // Hovering elsewhere takes over temporarily...
    act(() => all[2].dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    expect(container.querySelector(".chart__tip")?.textContent).toContain("Hour 2");
    // ...and leaving the chart falls back to the pinned one.
    act(() => container.querySelector("svg")!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
    expect(container.querySelector(".chart__tip")?.textContent).toContain("Hour 1");

    act(() => all[1].dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(container.querySelector(".chart__tip")).toBeNull();
  });

  it("toggles the pin withEnter and clears it with Escape", () => {
    const { container } = render(<StackedBarChart buckets={buckets} series={series} format={String} ariaLabel="energy" />);
    const all = slots(container);
    act(() => all[1].focus());
    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(container.querySelector(".chart__tip")?.textContent).toContain("Hour 1");
    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector(".chart__tip")).toBeNull();
  });
});

describe("StackedBarChart markers", () => {
  it("draws marker dots with titles and fires clicks", () => {
    const onMarkerClick = vi.fn();
    const { container } = render(
      <StackedBarChart
        buckets={buckets}
        series={series}
        format={String}
        ariaLabel="energy"
        markers={[
          { key: "1", label: "Decode bench finished", kind: "bench", eventId: 7 },
          { key: "1", label: "GPU is running hot", kind: "alert", eventId: 8 },
          { key: "missing", label: "Nowhere", kind: "deploy" },
        ]}
        onMarkerClick={onMarkerClick}
      />
    );
    const dots = container.querySelectorAll("circle.chart__marker");
    expect(dots).toHaveLength(2);
    expect(dots[0].querySelector("title")?.textContent).toBe("Decode bench finished");
    act(() => dots[1].dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onMarkerClick).toHaveBeenCalledWith(expect.objectContaining({ eventId: 8, kind: "alert" }));
  });
});
