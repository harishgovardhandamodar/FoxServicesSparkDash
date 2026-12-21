import { act } from "react";
import { SHOWCASE_ID, STORAGE_ID, TRAINING_ID, benchId, idToPath } from "../../constants";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppSidebar, RAIL_KEYBOARD_CODES, markRailDrop } from "./AppSidebar";
import { MobileTabBar } from "./MobileTabBar";
import { CommandPalette, filterCommands, fuzzyScore, type PaletteCommand } from "./CommandPalette";
import { ViewPresetBar } from "./ViewPresetBar";
import { deleteViewPreset, readViewPresets, saveViewPreset } from "../../shared/viewPresets";
import { railSubLabel, showcaseTarget } from "./sparkSummary";
import { makeSpark } from "../../testing/fixtures";
import { render } from "../../testing/render";

const cmd = (id: string, label: string, group = "Go to", run = () => {}): PaletteCommand => ({ id, group, label, run });

describe("command palette matching", () => {
  it("ranks prefix and substring hits above scattered subsequences", () => {
    expect(fuzzyScore("spa", "Spark one")).toBeGreaterThan(fuzzyScore("spa", "Add a Spark"));
    expect(fuzzyScore("zzz", "Spark one")).toBe(-Infinity);
  });

  it("filters to matching commands and keeps everything for an empty query", () => {
    const all = [cmd("a", "Overview"), cmd("b", "spark-01"), cmd("c", "Open settings", "Actions")];
    expect(filterCommands(all, "")).toHaveLength(3);
    expect(filterCommands(all, "set").map((c) => c.id)).toEqual(["c"]);
    expect(filterCommands(all, "nomatchxyz")).toHaveLength(0);
  });

  it("puts recents first with no query and boosts them while searching", () => {
    const all = [cmd("a", "Settings"), cmd("b", "Spark settings"), cmd("c", "Overview")];
    expect(filterCommands(all, "", ["c", "a"]).map((c) => c.id)).toEqual(["c", "a", "b"]);
    // Both a/b match "settings" equally; the recent one wins the tie.
    expect(filterCommands(all, "settings", ["b"])[0].id).toBe("b");
    expect(filterCommands(all, "settings")[0].id).toBe("a");
  });
});

describe("CommandPalette", () => {
  it("runs the highlighted command on Enter and closes", () => {
    const run = vi.fn();
    const onClose = vi.fn();
    render(<CommandPalette open onClose={onClose} commands={[cmd("a", "Overview", "Go to", run)]} />);
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Search commands"]')!;
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalled();
    expect(run).toHaveBeenCalled();
  });

  it("records a run as recent and surfaces it under Recent on the next open", () => {
    localStorage.clear();
    const run = vi.fn();
    const commands = [cmd("a", "Overview", "Go to", run), cmd("b", "Token totals", "Go to")];
    const first = render(<CommandPalette open onClose={() => {}} commands={commands} />);
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Search commands"]')!;
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(run).toHaveBeenCalledOnce();
    expect(JSON.parse(localStorage.getItem("foxdash.palette.recent")!)).toEqual(["a"]);
    first.root.unmount();

    render(<CommandPalette open onClose={() => {}} commands={commands} />);
    const groups = [...document.querySelectorAll(".palette__group")].map((g) => g.textContent);
    expect(groups[0]).toBe("Recent");
    expect(document.querySelector('[role="option"]')?.textContent).toContain("Overview");
    localStorage.clear();
  });

  it("renders nothing when closed", () => {
    render(<CommandPalette open={false} onClose={() => {}} commands={[cmd("a", "Overview")]} />);
    expect(document.querySelector(".palette")).toBeNull();
  });
});

describe("AppSidebar", () => {
  it("keeps Quality compare out of the rail and highlights Quality while its compare sub-page is open", () => {
    const { container } = render(
      <AppSidebar
        sparks={[]}
        activeId={null}
        onSelect={() => {}}
        onAdd={() => {}}
        onOpenSettings={() => {}}
        onOpenSearch={() => {}}
        connected
        benchType="quality-compare"
        onSelectBench={() => {}}
      />
    );
    const names = [...container.querySelectorAll("#rail-benchmarks .rail-item__name")].map((n) => n.textContent);
    expect(names).toContain("Quality");
    expect(names).not.toContain("Quality compare");
    const quality = [...container.querySelectorAll("#rail-benchmarks .rail-item")].find((n) => n.textContent === "Quality");
    expect(quality?.className).toContain("is-active");
  });

  it("lists every Spark, marks the active one and shows an off label for offline units", () => {
    const sparks = [makeSpark("a"), makeSpark("b", false)];
    const { container } = render(
      <AppSidebar
        sparks={sparks}
        activeId="b"
        onSelect={() => {}}
        onAdd={() => {}}
        onReorder={() => {}}
        onOpenSettings={() => {}}
        onOpenSearch={() => {}}
        connected
      />
    );
    expect(container.querySelector('nav[aria-label="Sparks"]')?.textContent).toContain("Spark a");
    expect(container.querySelector('[aria-current="page"]')?.textContent).toContain("Spark b");
    expect(railSubLabel(sparks[1])).toBe("off");
    expect(container.querySelector('nav[aria-label="Sparks"] [aria-current="page"]')?.getAttribute("title")).toContain("(offline)");
  });

  it("shows the opt-in API Keys entry only when enabled", () => {
    const props = { sparks: [makeSpark()], activeId: null, onSelect: vi.fn(), onAdd: vi.fn(), onOpenSettings: vi.fn(), onOpenSearch: vi.fn(), connected: true };
    const off = render(<AppSidebar {...props} />);
    expect(off.container.querySelector('a[href="/api-keys"]')).toBeNull();
    const on = render(<AppSidebar {...props} showApiKeys />);
    expect(on.container.querySelector('a[href="/api-keys"]')?.textContent).toContain("API Keys");
  });

  it("shows training navigation only when the server capability is enabled", () => {
    const props = { sparks: [], activeId: TRAINING_ID, onSelect: vi.fn(), onAdd: vi.fn(), onOpenSettings: vi.fn(), onOpenSearch: vi.fn(), connected: true };
    const off = render(<AppSidebar {...props} />);
    expect(off.container.querySelector('a[href="/training"]')).toBeNull();
    const on = render(<AppSidebar {...props} showTraining />);
    const link = on.container.querySelector<HTMLAnchorElement>('a[href="/training"]')!;
    expect(link.getAttribute("aria-current")).toBe("page");
    act(() => link.click());
    expect(props.onSelect).toHaveBeenCalledWith(TRAINING_ID);
  });

  it("shows a visible logout control in the rail only while signed in", () => {
    const onLogout = vi.fn();
    const props = { sparks: [], activeId: null, onSelect: vi.fn(), onAdd: vi.fn(), onOpenSettings: vi.fn(), onOpenSearch: vi.fn(), connected: true };
    const off = render(<AppSidebar {...props} onLogout={onLogout} />);
    expect(off.container.querySelector('button[title="Log out"]')).toBeNull();
    const on = render(<AppSidebar {...props} signedIn onLogout={onLogout} />);
    const button = on.container.querySelector<HTMLButtonElement>('button[title="Log out"]')!;
    expect(button.textContent).toContain("Log out");
    act(() => button.click());
    expect(onLogout).toHaveBeenCalledOnce();
  });

  it("tags a read-only session in the rail account area", () => {
    const props = { sparks: [], activeId: null, onSelect: vi.fn(), onAdd: vi.fn(), onOpenSettings: vi.fn(), onOpenSearch: vi.fn(), connected: true };
    const admin = render(<AppSidebar {...props} signedIn onLogout={() => {}} />);
    expect(admin.container.textContent).not.toContain("Read-only");
    const viewer = render(<AppSidebar {...props} signedIn role="readonly" onLogout={() => {}} />);
    expect(viewer.container.querySelector("button[title=\"Log out\"]")?.textContent).toContain("Read-only");
  });

  it("prefetches a split route when its navigation link is hovered or focused", () => {
    const onPrefetch = vi.fn();
    const { container } = render(
      <AppSidebar
        sparks={[]}
        activeId={null}
        onSelect={() => {}}
        onAdd={() => {}}
        onOpenSettings={() => {}}
        onOpenSearch={() => {}}
        onSelectBench={() => {}}
        onPrefetch={onPrefetch}
        connected
      />
    );
    const focus = (href: string) => {
      const link = container.querySelector<HTMLAnchorElement>(`a[href="${href}"]`)!;
      act(() => link.focus());
    };
    focus(idToPath(STORAGE_ID));
    expect(onPrefetch).toHaveBeenLastCalledWith(STORAGE_ID);
    focus(idToPath(SHOWCASE_ID));
    expect(onPrefetch).toHaveBeenLastCalledWith(SHOWCASE_ID);
    focus(idToPath(benchId("decode")));
    expect(onPrefetch).toHaveBeenLastCalledWith(benchId("decode"));
    // Non-split destinations do not trigger a prefetch.
    const calls = onPrefetch.mock.calls.length;
    focus("/temps");
    expect(onPrefetch).toHaveBeenCalledTimes(calls);
  });

  it("links the Temps page with a deep-linkable href", () => {
    const { container } = render(
      <AppSidebar sparks={[]} activeId={null} onSelect={() => {}} onAdd={() => {}} onOpenSettings={() => {}} onOpenSearch={() => {}} connected />
    );
    const link = container.querySelector<HTMLAnchorElement>('a[href="/temps"]')!;
    expect(link.textContent).toContain("Temps");
  });

  it("only offers the showcase when an online Spark has a reachable LLM", () => {
    expect(showcaseTarget([makeSpark("a", false)])).toBeNull();
  });

  it("uses Strata activity flags instead of displaying an unmeasured zero decode rate", () => {
    const spark = makeSpark("strata");
    Object.assign(spark.metrics.llm[0], { backend: "strata", generationTps: 0, prefillTps: 0, prefillActive: true, decodeActive: false });
    const { container, root } = render(
      <AppSidebar sparks={[spark]} activeId={null} onSelect={() => {}} onAdd={() => {}} onOpenSettings={() => {}} onOpenSearch={() => {}} connected />,
    );
    const label = () => container.querySelector(".rail-item__sub")?.textContent;

    expect(label()).toBe("prefilling");
    act(() => root.render(
      <AppSidebar sparks={[{ ...spark, metrics: { ...spark.metrics, llm: [{ ...spark.metrics.llm[0], prefillActive: false, decodeActive: true }] } }]} activeId={null} onSelect={() => {}} onAdd={() => {}} onOpenSettings={() => {}} onOpenSearch={() => {}} connected />,
    ));
    expect(label()).toBe("decoding");
    act(() => root.render(
      <AppSidebar sparks={[{ ...spark, metrics: { ...spark.metrics, llm: [{ ...spark.metrics.llm[0], prefillActive: false, decodeActive: false }] } }]} activeId={null} onSelect={() => {}} onAdd={() => {}} onOpenSettings={() => {}} onOpenSearch={() => {}} connected />,
    ));
    expect(label()).toBe("0.0");
  });

  it("keeps rates in the sortable rail and prioritizes offline and worker labels", () => {
    const strata = makeSpark("strata");
    Object.assign(strata.metrics.llm[0], { backend: "strata", generationTps: 42.5, prefillTps: 0, decodeActive: true });
    const offline = makeSpark("offline", false);
    Object.assign(offline.metrics, { llm: [{ ...strata.metrics.llm[0], prefillActive: true, generationTps: 0 }] });
    const worker = makeSpark("worker");
    Object.assign(worker, { role: "worker", workerNode: true });
    Object.assign(worker.metrics.llm[0], { backend: "strata", generationTps: 0, prefillActive: true });
    const { container } = render(
      <AppSidebar sparks={[strata, offline, worker]} activeId={null} onSelect={() => {}} onAdd={() => {}} onReorder={() => {}} onOpenSettings={() => {}} onOpenSearch={() => {}} connected />,
    );
    const labels = [...container.querySelectorAll(".rail-item__sub")].map((label) => label.textContent);
    expect(labels).toEqual(["42.5", "off", "worker"]);
  });
});

describe("keyboard access", () => {
  it("the rail's keyboard drag does not start on Enter or Space", () => {
    expect(RAIL_KEYBOARD_CODES.start).not.toContain("Enter");
    expect(RAIL_KEYBOARD_CODES.start).not.toContain("Space");
    expect(RAIL_KEYBOARD_CODES.end).toContain("Enter");
  });

  it("Enter on a rail Spark is left to the link (not prevented by the drag sensor)", () => {
    const onSelect = vi.fn();
    const { container } = render(
      <AppSidebar sparks={[makeSpark("a"), makeSpark("b")]} activeId={null} onSelect={onSelect} onAdd={() => {}} onReorder={() => {}} onOpenSettings={() => {}} onOpenSearch={() => {}} connected />
    );
    const btn = container.querySelector<HTMLAnchorElement>('nav[aria-label="Sparks"] a')!;
    const ev = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true });
    act(() => {
      btn.dispatchEvent(ev);
    });
    expect(ev.defaultPrevented).toBe(false);
  });
});

describe("rail drag", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it("the click that follows a drop does not open the Spark, a later click does", () => {
    const onSelect = vi.fn();
    const { container } = render(
      <AppSidebar sparks={[makeSpark("a"), makeSpark("b")]} activeId={null} onSelect={onSelect} onAdd={() => {}} onReorder={() => {}} onOpenSettings={() => {}} onOpenSearch={() => {}} connected />
    );
    const link = container.querySelector<HTMLAnchorElement>('nav[aria-label="Sparks"] a')!;
    act(() => markRailDrop());
    act(() => link.click());
    expect(onSelect).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(500));
    act(() => link.click());
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});

describe("rail drag native click", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it("cancels the link's default navigation even when the click is stopped at the document", () => {
    const { container } = render(
      <AppSidebar sparks={[makeSpark("a"), makeSpark("b")]} activeId={null} onSelect={() => {}} onAdd={() => {}} onReorder={() => {}} onOpenSettings={() => {}} onOpenSearch={() => {}} connected />
    );
    const link = container.querySelector<HTMLAnchorElement>('nav[aria-label="Sparks"] a')!;
    // What dnd-kit does while a drag winds down.
    const stop = (e: Event) => e.stopPropagation();
    document.addEventListener("click", stop, true);
    try {
      act(() => markRailDrop());
      const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
      link.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
      act(() => vi.advanceTimersByTime(500));
      const later = new MouseEvent("click", { bubbles: true, cancelable: true });
      link.dispatchEvent(later);
      expect(later.defaultPrevented).toBe(false);
    } finally {
      document.removeEventListener("click", stop, true);
    }
  });
});

describe("CommandPalette accessibility", () => {
  it("restores focus to the trigger when the palette closes", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Open palette";
    document.body.appendChild(trigger);
    trigger.focus();
    const { root } = render(<CommandPalette open onClose={() => {}} commands={[cmd("a", "Overview")]} />);
    expect(document.activeElement).not.toBe(trigger);
    act(() => {
      root.render(<CommandPalette open={false} onClose={() => {}} commands={[cmd("a", "Overview")]} />);
    });
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  const cmds = [cmd("a", "Overview"), cmd("b", "Energy")];
  const input = () => document.querySelector<HTMLInputElement>('input[aria-label="Search commands"]')!;

  it("points the input at the selected option and follows the arrow keys", () => {
    render(<CommandPalette open onClose={() => {}} commands={cmds} />);
    expect(input().getAttribute("role")).toBe("combobox");
    expect(input().getAttribute("aria-controls")).toBe(document.querySelector('[role="listbox"]')!.id);
    expect(input().getAttribute("aria-activedescendant")).toBe(document.querySelectorAll('[role="option"]')[0].id);
    act(() => {
      input().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(input().getAttribute("aria-activedescendant")).toBe(document.querySelectorAll('[role="option"]')[1].id);
    expect(document.querySelectorAll('[role="option"]')[1].getAttribute("aria-selected")).toBe("true");
  });

  it("applies two ArrowDown keydowns from one React batch", () => {
    render(<CommandPalette open onClose={() => {}} commands={[...cmds, cmd("c", "Temps")]} />);
    act(() => {
      input().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      input().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(input().getAttribute("aria-activedescendant")).toBe(document.querySelectorAll('[role="option"]')[2].id);
  });

  it("ignores Enter while an IME is composing", () => {
    const run = vi.fn();
    render(<CommandPalette open onClose={() => {}} commands={[cmd("a", "Overview", "Go to", run)]} />);
    act(() => {
      input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }));
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("moves focus into the dialog, makes the app inert, and restores both on close", () => {
    const root = document.createElement("div");
    root.id = "root";
    const opener = document.createElement("button");
    root.append(opener);
    document.body.append(root);
    opener.focus();
    const { root: r } = render(<CommandPalette open commands={cmds} onClose={() => {}} />);
    expect(document.activeElement).toBe(input());
    expect(root.hasAttribute("inert")).toBe(true);
    act(() => r.render(<CommandPalette open={false} commands={cmds} onClose={() => {}} />));
    expect(root.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(opener);
  });
});

describe("MobileTabBar sheet", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("traps focus in the sheet and gives it back to the Sparks button on Escape", () => {
    const sparks = [makeSpark("a")];
    const { container } = render(
      <MobileTabBar sparks={sparks} activeId={null} onSelect={() => {}} onAdd={() => {}} onOpenSettings={() => {}} />
    );
    const opener = [...container.querySelectorAll("button")].find((b) => b.textContent === "Sparks")!;
    opener.focus();
    act(() => opener.click());
    const sheet = document.querySelector(".sheet")!;
    expect(sheet.contains(document.activeElement)).toBe(true);
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    // The sheet slides down first, then unmounts.
    expect(document.querySelector(".sheet.is-leaving")).not.toBeNull();
    act(() => vi.advanceTimersByTime(400));
    expect(document.querySelector(".sheet")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("gates training in the mobile Stats sheet and highlights the selected training page", () => {
    const props = { sparks: [], activeId: TRAINING_ID, onSelect: vi.fn(), onAdd: vi.fn(), onOpenSettings: vi.fn() };
    const off = render(<MobileTabBar {...props} />);
    act(() => [...off.container.querySelectorAll("button")].find((b) => b.textContent === "Stats")!.click());
    expect([...document.querySelectorAll(".sheet .rail-item__name")].map((row) => row.textContent)).not.toContain("Training");
    act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    act(() => vi.advanceTimersByTime(400));
    const on = render(<MobileTabBar {...props} showTraining />);
    expect(on.container.querySelector("nav")?.getAttribute("data-tab")).toBe("2");
    act(() => [...on.container.querySelectorAll("button")].find((b) => b.textContent === "Stats")!.click());
    const entry = [...document.querySelectorAll<HTMLButtonElement>(".sheet .rail-item")].find((b) => b.textContent === "Training")!;
    act(() => entry.click());
    expect(props.onSelect).toHaveBeenCalledWith(TRAINING_ID);
  });

  it("Stats opens Token totals, Fleet energy, Temps, Activity, Storage and Diagnostics; Sparks lists Storage under Benchs & Tools; Showcase follows Prefill", () => {
    const onSelect = vi.fn();
    const { container } = render(
      <MobileTabBar sparks={[makeSpark("a")]} activeId={null} onSelect={onSelect} onAdd={() => {}} onOpenSettings={() => {}} />
    );
    const tab = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === name)!;
    expect(tab("Search")).toBeUndefined();
    act(() => tab("Stats").click());
    let names = [...document.querySelectorAll(".sheet .rail-item__name")].map((n) => n.textContent);
    expect(names).toEqual(["Token totals", "Hallucination checks", "Terminal", "Design & architecture", "Spark-Cluster", "Cost compare", "Fleet energy", "Temps", "Activity", "Storage", "Diagnostics"]);
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    act(() => vi.advanceTimersByTime(400));
    act(() => tab("Sparks").click());
    names = [...document.querySelectorAll(".sheet .rail-item__name")].map((n) => n.textContent);
    expect(names).not.toContain("Token totals");
    expect(names).not.toContain("Fleet energy");
    expect(names).not.toContain("Activity");
    expect(names).toContain("Storage");
    expect(names.indexOf("Showcase")).toBe(names.indexOf("Prefill") + 1);
    const labels = [...document.querySelectorAll(".sheet .rail-label")].map((n) => n.textContent);
    expect(labels).toContain("Benchs & Tools");
    expect(labels).not.toContain("Benchmarks");
    // Storage sits in the Benchs & Tools section and opens the Storage pane.
    const storage = [...document.querySelectorAll<HTMLButtonElement>(".sheet .rail-item")].find((b) => b.textContent === "Storage")!;
    act(() => storage.click());
    expect(onSelect).toHaveBeenCalledWith("__storage__");
  });
});

describe("view presets store", () => {
  it("saves, reads and deletes custom presets per kind", () => {
    localStorage.removeItem("foxdash.viewPresets.v1");
    const created = saveViewPreset("tokens", "My view", { range: "30d", groupBy: "model" });
    saveViewPreset("activity", "Other", { range: "24h" });
    expect(readViewPresets().map((p) => p.name)).toEqual(["Other", "My view"]);
    expect(readViewPresets().find((p) => p.id === created.id)?.params).toEqual({ range: "30d", groupBy: "model" });
    deleteViewPreset(created.id);
    expect(readViewPresets()).toHaveLength(1);
    localStorage.removeItem("foxdash.viewPresets.v1");
  });

  it("tolerates corrupt storage", () => {
    localStorage.setItem("foxdash.viewPresets.v1", "{nope");
    expect(readViewPresets()).toEqual([]);
    localStorage.setItem("foxdash.viewPresets.v1", JSON.stringify([{ id: 1 }, null, { id: "x", name: "Ok", kind: "tokens", params: { range: "7d" } }]));
    expect(readViewPresets()).toHaveLength(1);
    localStorage.removeItem("foxdash.viewPresets.v1");
  });
});

describe("ViewPresetBar", () => {
  it("applies a builtin preset and saves/deletes a custom one", async () => {
    localStorage.removeItem("foxdash.viewPresets.v1");
    const onApply = vi.fn();
    const { container } = render(
      <ViewPresetBar
        kind="tokens"
        builtins={[{ id: "builtin:by-model-30d", label: "By model (30d)", params: { range: "30d", groupBy: "model" } }]}
        currentParams={{ range: "7d", groupBy: "type" }}
        onApply={onApply}
      />
    );
    const select = container.querySelector<HTMLSelectElement>("select")!;
    act(() => {
      select.value = "builtin:by-model-30d";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onApply).toHaveBeenCalledWith({ range: "30d", groupBy: "model" });

    const saveBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Save view")!;
    act(() => saveBtn.click());
    const name = container.querySelector<HTMLInputElement>('input[aria-label="Preset name"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Mine");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const confirm = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Save view")!;
    act(() => confirm.click());
    expect(readViewPresets().map((p) => p.name)).toEqual(["Mine"]);
    expect(readViewPresets()[0].params).toEqual({ range: "7d", groupBy: "type" });

    const del = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Delete preset")!;
    act(() => del.click());
    expect(readViewPresets()).toEqual([]);
    localStorage.removeItem("foxdash.viewPresets.v1");
  });
});
