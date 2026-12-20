import { act } from "react";
import { beforeEach, describe, expect, it } from "vitest";

beforeEach(() => {
  window.history.replaceState(null, "", window.location.pathname);
  localStorage.removeItem("foxdash.visit.baseline.v1");
});
import { OverviewPage } from "./OverviewPage";
import { render } from "../../testing/render";
import type { SparkSnapshot } from "../../api/types";

/** The RTX PRO 6000 host as the live instance reported it. */
function host(overrides: { cpuTemp?: number; kind?: "spark" | "host" } = {}): SparkSnapshot {
  return {
    id: "rtx-pro-6000",
    name: "RTX PRO 6000",
    kind: overrides.kind ?? "host",
    online: true,
    uptime: 1000,
    disabledDevices: [],
    disabledInterfaces: [],
    llmPort: 30000,
    llmPorts: [30000],
    metrics: {
      gpu: {
        usage: 37,
        temperature: 44,
        vram: { used: 90_000, total: 97_887, available: 7_887, percentage: 92 },
        power: { draw: 80, limit: 600 },
      },
      cpu: { temperature: overrides.cpuTemp ?? 0 },
      ram: { used: 40_000, total: 128_000 },
      storage: [
        { label: "/", device: "nvme1n1p2", used: 836_010, total: 1_875_626, percentage: 44.6 },
      ],
      llm: [{ available: true, backend: "sglang", modelId: "qwen38-exl3-ple8", generationTps: 0, prefillTps: 0 }],
    },
  } as unknown as SparkSnapshot;
}

/** Bar labels in render order. */
function barLabels(container: HTMLElement): string[] {
  return [
    ...container.querySelectorAll(
      ".ov-lbl > span:first-child, .space-y-1 > div:first-child > span:first-child"
    ),
  ].map(
    (el) => el.textContent ?? ""
  );
}

describe("Overview card", () => {
  it("names each bar for what it measures", () => {
    const { container } = render(<OverviewPage sparks={[host({ cpuTemp: 51 })]} />);
    expect(barLabels(container)).toEqual(["VRAM", "GPU", "RAM", "GPU temp", "GPU power", "CPU temp"]);
  });

  it("calls the temperature bar GPU temp even without a CPU sensor", () => {
    // A GB10 has no CPU package sensor; this used to read "Temperature".
    const { container } = render(<OverviewPage sparks={[host({ kind: "spark" })]} />);
    expect(barLabels(container)).toEqual(["VRAM", "GPU", "GPU temp", "GPU power"]);
  });

  it("fits a 1.8 TB root disk in the Storage mini-stat", () => {
    const { container } = render(<OverviewPage sparks={[host()]} />);
    const label = [...container.querySelectorAll("span")].find((el) => el.textContent === "Storage");
    const value = label?.nextElementSibling as HTMLElement | null;
    expect(value?.textContent).toBe("816 GB / 1.8 TB");
    expect(value?.title).toBe("816.4 GB of 1831.7 GB used (45%)");
  });

  it("calls SGLang by its name", () => {
    const { container } = render(<OverviewPage sparks={[host()]} />);
    // The engine name rides in the model row's tooltip.
    expect(container.querySelector('[title*="SGLang"]')).not.toBeNull();
    expect(container.innerHTML).not.toContain("sgLang");
  });
});

describe("Overview panels can be hidden", () => {
  const tileLabels = (c: HTMLElement) => [...c.querySelectorAll(".ov-kpi .eyebrow")].map((e) => e.textContent);

  it("shows the four tiles, the cards and Recent activity by default", () => {
    const { container } = render(<OverviewPage sparks={[host()]} />);
    expect(tileLabels(container)).toEqual(["Fleet decode", "Fleet power", "Memory in use", "Online"]);
    expect(container.querySelector('[aria-label="Recent activity"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Inference activity");
  });

  it("counts hidden cluster workers in Fleet power", () => {
    const head = { ...host({ kind: "spark" }), id: "head", role: "head" } as SparkSnapshot;
    const worker = { ...host({ kind: "spark" }), id: "worker", role: "worker" } as SparkSnapshot;
    const { container } = render(<OverviewPage sparks={[head, worker]} hideWorkers />);
    const power = [...container.querySelectorAll(".ov-kpi")].find((k) => k.textContent?.includes("Fleet power"));
    expect(power?.querySelector(".big-num")?.textContent).toContain("160");
  });

  it("hides single tiles and sizes the row to the rest", () => {
    const { container } = render(<OverviewPage sparks={[host()]} kpis={{ decode: false, memory: false }} />);
    expect(tileLabels(container)).toEqual(["Fleet power", "Online"]);
    expect(container.querySelector(".ov-kpis")?.getAttribute("data-count")).toBe("2");
  });

  it("drops the whole tile row when every tile is hidden", () => {
    const { container } = render(
      <OverviewPage sparks={[host()]} kpis={{ decode: false, power: false, memory: false, tokens: false }} />
    );
    expect(container.querySelector(".ov-kpis")).toBeNull();
  });

  it("hides Recent activity, and the side column when nothing is left in it", () => {
    const { container } = render(
      <OverviewPage sparks={[host()]} showActivityFeed={false} showFleetEnergy={false} showLlmTokenTotals={false} />
    );
    expect(container.querySelector('[aria-label="Recent activity"]')).toBeNull();
    expect(container.querySelector(".ov-side")).toBeNull();
  });
});

describe("Overview search and issues filter", () => {
  function setNativeValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  }
  const change = (el: HTMLInputElement | HTMLSelectElement, value: string) => {
    act(() => {
      setNativeValue(el, value);
      el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    });
  };

  it("matches units by model, IP, role, and kind", () => {
    const alpha = { ...host(), id: "alpha", name: "Alpha", lanIp: "10.0.0.8", role: "head" } as SparkSnapshot;
    alpha.metrics.network = { primaryInterface: "eth0", linkSpeedMbps: 10000, interfaces: [{ name: "eth0", ip: "10.0.0.8", rxSpeed: 0, txSpeed: 0, operstate: "up" }] };
    const beta = { ...host(), id: "beta", name: "Beta", kind: "nas", metrics: { ...host().metrics, llm: [{ available: true, backend: "ollama", modelId: "llama3", generationTps: 0, prefillTps: 0 }] } } as SparkSnapshot;
    const { container } = render(<OverviewPage sparks={[alpha, beta]} showOverviewSearch />);
    const input = container.querySelector('input[aria-label="Search fleet units"]') as HTMLInputElement;
    const cardText = () => container.querySelector(".ov-sparks")?.textContent ?? "";
    change(input, "qwen38");
    expect(cardText()).toContain("Alpha");
    expect(cardText()).not.toContain("Beta");
    change(input, "10.0.0.8");
    expect(cardText()).toContain("Alpha");
    change(input, "nas");
    expect(cardText()).toContain("Beta");
    expect(cardText()).not.toContain("Alpha");
  });

  it("includes health findings and non-disk exceptions in Issues", () => {
    const healthy = host();
    const highDisk = { ...host(), id: "disk", name: "Disk", metrics: { ...host().metrics, storage: [{ ...host().metrics.storage[0], percentage: 95 }] } } as SparkSnapshot;
    const llmDown = { ...host(), id: "llm", name: "LLM down", metrics: { ...host().metrics, llm: [{ available: false }] } } as SparkSnapshot;
    const health = { ...host(), id: "health", name: "Health", health: [{ id: "thermal", severity: "warn", title: "Hot", detail: "85°C", hint: "" }] } as unknown as SparkSnapshot;
    const { container } = render(<OverviewPage sparks={[healthy, highDisk, llmDown, health]} showOverviewSearch />);
    const select = container.querySelector('select[aria-label="Filter units by status"]') as HTMLSelectElement;
    expect(select).not.toBeNull();
    change(select, "issues");
    const text = container.querySelector(".ov-sparks")?.textContent ?? "";
    expect(text).toContain("Disk");
    expect(text).toContain("LLM down");
    expect(text).toContain("Health");
    expect(text).not.toContain("RTX PRO 6000");
  });
});
