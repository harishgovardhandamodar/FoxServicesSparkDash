import { beforeEach, expect, it, vi } from "vitest";
import { flush, render } from "../../testing/render";
import { DesignPage } from "./DesignPage";

vi.mock("mermaid", () => ({
  default: {
    initialize: () => {},
    render: async (id: string) => ({ svg: `<svg data-mermaid="${id}"></svg>` }),
  },
}));

beforeEach(() => {
  localStorage.clear();
});

it("renders the architecture sections and every diagram", async () => {
  const { container } = render(<DesignPage />);
  await flush();
  await flush();

  expect(container.querySelector("h1")?.textContent).toBe("Design & architecture");
  expect(container.textContent).toContain("Trust boundaries");
  expect(container.textContent).toContain("LLM gateway and token accounting");
  expect(container.textContent).toContain("Core server model (UML)");

  const diagrams = container.querySelectorAll("svg[data-mermaid]");
  expect(diagrams.length).toBe(8);
});
