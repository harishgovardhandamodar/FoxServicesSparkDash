import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SparkSnapshot } from "../../api/types";
import { flush, render } from "../../testing/render";
import { QuickTestPanel } from "./QuickTestPanel";

const mocks = vi.hoisted(() => ({
  quickTestLlm: vi.fn(),
}));

vi.mock("../../api/client", () => ({
  quickTestLlm: mocks.quickTestLlm,
}));

function sparkFixture(overrides: Record<string, unknown> = {}): SparkSnapshot {
  return {
    id: "spark-1",
    name: "Spark 1",
    kind: "spark",
    online: true,
    llmPort: 8000,
    llmPorts: [8000],
    metrics: {
      llm: [
        {
          port: 8000,
          available: true,
          backend: "vllm",
          modelId: "fixture-model",
          models: ["fixture-model"],
          generationTps: 10,
        },
      ],
    },
    ...overrides,
  } as unknown as SparkSnapshot;
}

function buttonByText(text: string): HTMLButtonElement {
  const btn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(text));
  if (!btn) throw new Error(`button not found: ${text}`);
  return btn;
}

describe("QuickTestPanel", () => {
  beforeEach(() => {
    mocks.quickTestLlm.mockReset();
  });

  it("fills the prompt from a sample and shows the reply with usage meta", async () => {
    mocks.quickTestLlm.mockResolvedValue({
      content: "A haiku-ish reply",
      modelId: "fixture-model",
      port: 8000,
      via: "direct",
      latencyMs: 123,
      finishReason: "stop",
      usage: { prompt_tokens: 9, completion_tokens: 7, total_tokens: 16 },
    });
    const { container } = render(<QuickTestPanel spark={sparkFixture()} />);

    buttonByText("Write a haiku").click();
    await flush();
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Prompt"]')!;
    expect(textarea.value).toContain("haiku");

    buttonByText("Run test").click();
    for (let i = 0; i < 6; i++) await flush();

    expect(mocks.quickTestLlm).toHaveBeenCalledWith("spark-1", expect.objectContaining({
      port: 8000,
      modelId: "fixture-model",
      prompt: expect.stringContaining("haiku"),
    }));
    expect(container.textContent).toContain("A haiku-ish reply");
    expect(container.textContent).toContain("123 ms");
    expect(container.textContent).toContain("9 prompt tokens");
  });

  it("keeps Run disabled until a prompt is entered", () => {
    render(<QuickTestPanel spark={sparkFixture()} />);
    expect(buttonByText("Run test").disabled).toBe(true);
  });

  it("shows the server error when the test request fails", async () => {
    mocks.quickTestLlm.mockRejectedValue(new Error("Model endpoint returned nope"));
    const { container } = render(<QuickTestPanel spark={sparkFixture()} />);
    buttonByText("Explain quantization").click();
    await flush();
    buttonByText("Run test").click();
    for (let i = 0; i < 6; i++) await flush();
    expect(container.textContent).toContain("Quick test failed");
    expect(container.textContent).toContain("Model endpoint returned nope");
  });

  it("hints that no model is serving when the port reports unavailable", () => {
    const spark = sparkFixture();
    (spark.metrics.llm as unknown[])[0] = { port: 8000, available: false, backend: null, modelId: null };
    const { container } = render(<QuickTestPanel spark={spark} />);
    expect(container.textContent).toContain("No model is reporting on this port");
  });
});
