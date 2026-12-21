import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "../../i18n";
import { makeSpark } from "../../testing/fixtures";
import { flush, render } from "../../testing/render";
import { TerminalPage } from "./TerminalPage";

// ─── xterm stubs ───────────────────────────────────────────
const termInstances: StubTerm[] = [];
class StubTerm {
  options: Record<string, unknown>;
  cols = 80;
  rows = 24;
  written: string[] = [];
  onDataCb: ((data: string) => void) | null = null;
  constructor(opts: Record<string, unknown>) {
    this.options = opts;
    termInstances.push(this);
  }
  loadAddon() {}
  open() {}
  write(data: string) { this.written.push(data); }
  onData(cb: (data: string) => void) { this.onDataCb = cb; }
  onResize() {}
  focus() {}
  dispose() {}
}
class StubFitAddon {
  fit() {}
  proposeDimensions() { return { cols: 100, rows: 30 }; }
}
vi.mock("@xterm/xterm", () => ({ Terminal: StubTerm }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: StubFitAddon }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

// ─── WebSocket stub ────────────────────────────────────────
class StubWebSocket {
  static instances: StubWebSocket[] = [];
  static OPEN = 1;
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  url: string;
  constructor(url: string) {
    this.url = url;
    StubWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(data: string) { this.sent.push(data); }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  deliver(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

beforeEach(async () => {
  localStorage.clear();
  termInstances.length = 0;
  StubWebSocket.instances = [];
  vi.stubGlobal("WebSocket", StubWebSocket);
  await act(() => setLocale("en"));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await act(() => setLocale("en"));
});

const buttonByText = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text)!;

function localSpark(id = "spark-1") {
  const s = makeSpark(id);
  (s as unknown as { isLocal: boolean }).isLocal = true;
  return s;
}

it("renders a card per reachable node and connects with an init at the fitted size", async () => {
  const { container } = render(<TerminalPage sparks={[localSpark()]} />);
  await flush();
  expect(container.textContent).toContain("Spark spark-1");
  expect(container.textContent).toContain("Not connected");

  act(() => buttonByText(container, "Connect").click());
  await flush();
  await flush();

  expect(termInstances.length).toBe(1);
  expect(String(termInstances[0]!.options.fontFamily)).toContain("Geist Mono Variable");
  const ws = StubWebSocket.instances[0]!;
  expect(ws.url).toContain("/ws-terminal");
  const init = JSON.parse(ws.sent[0]!);
  expect(init).toEqual({ type: "init", sparkId: "spark-1", cols: 100, rows: 30 });

  // Typed input goes to the socket; server output lands in the terminal.
  act(() => termInstances[0]!.onDataCb?.("echo hi\n"));
  expect(JSON.parse(ws.sent[1]!)).toEqual({ type: "input", data: "echo hi\n" });
  act(() => ws.deliver({ type: "output", data: "hi there\r\n" }));
  expect(termInstances[0]!.written.join("")).toContain("hi there");
});

it("layout choices change the grid", async () => {
  const a = localSpark("spark-1");
  const b = localSpark("spark-2");
  const { container } = render(<TerminalPage sparks={[a, b]} />);
  await flush();
  const grid = container.querySelector(".term-grid") as HTMLElement;
  expect(grid.style.gridTemplateColumns).toContain("repeat(2");
  const layout = container.querySelector<HTMLSelectElement>('select[aria-label="Layout"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(layout, "1");
    layout.dispatchEvent(new Event("input", { bubbles: true }));
    layout.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
  expect(grid.style.gridTemplateColumns).toContain("repeat(1");
});
