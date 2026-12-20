import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { PanelState } from "./PanelState";
import { render } from "../../testing/render";

describe("PanelState", () => {
  it("loading announces itself and shows skeleton rows that stay hidden from AT", () => {
    const { container } = render(<PanelState kind="loading" label="Loading things…" rows={2} />);
    const root = container.querySelector('[role="status"]')!;
    expect(root.getAttribute("aria-busy")).toBe("true");
    expect(root.textContent).toContain("Loading things…");
    expect(root.querySelectorAll(".panel-state__bar")).toHaveLength(2);
    expect(root.querySelector('[aria-hidden="true"]')).not.toBeNull();
  });

  it("error is an alert with a retry action", () => {
    const onRetry = vi.fn();
    const { container } = render(
      <PanelState kind="error" message="Could not load: boom" onRetry={onRetry} retryLabel="Retry" />
    );
    const root = container.querySelector('[role="alert"]')!;
    expect(root.textContent).toContain("Could not load: boom");
    act(() => root.querySelector<HTMLButtonElement>("button")!.click());
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("error without a retry handler renders no button", () => {
    const { container } = render(<PanelState kind="error" message="Nope" />);
    expect(container.querySelector("button")).toBeNull();
  });

  it("empty shows title, message and a caller action", () => {
    const { container } = render(
      <PanelState
        kind="empty"
        title="Nothing yet"
        message="History builds up over time."
        action={<button type="button">Reload</button>}
      />
    );
    const root = container.querySelector('[role="status"]')!;
    expect(root.textContent).toContain("Nothing yet");
    expect(root.textContent).toContain("History builds up over time.");
    expect(root.querySelector("button")?.textContent).toBe("Reload");
  });
});
