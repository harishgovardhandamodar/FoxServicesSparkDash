import { act } from "react";
import { expect, it, vi } from "vitest";
import { setLocale } from "../../i18n";
import { render } from "../../testing/render";
import { EndpointTable } from "./TokenTables";

it("shows an external export without a network port with a dash", async () => {
  await act(() => setLocale("en"));
  const { container } = render(
    <EndpointTable
      rows={[
        {
          sparkId: "opencode-usage",
          port: 0,
          models: ["gpt-6-luna"],
          generated: 10,
          prompt: 100,
          cached: 20,
          unreported: 0,
          computed: 80,
          total: 110,
          cacheReported: true,
          cacheRate: 0.2,
          share: 1,
        },
      ]}
      sparkName={() => "OpenCode usage (usage.csv)"}
      knownSpark={() => false}
    />
  );
  const row = [...container.querySelectorAll("tr")].find((r) =>
    r.textContent?.includes("OpenCode usage (usage.csv)")
  );
  expect(row).not.toBeUndefined();
  const cells = [...row!.querySelectorAll("td")];
  expect(cells[0]?.textContent).toContain("OpenCode usage (usage.csv)");
  expect(cells[1]?.textContent).toBe("—");
});

it("tags external endpoints and drills down from a model chip", async () => {
  await act(() => setLocale("en"));
  const onSelectModel = vi.fn();
  const { container } = render(
    <EndpointTable
      rows={[
        {
          sparkId: "opencode-usage",
          port: 0,
          models: ["gpt-6-luna"],
          generated: 10,
          prompt: 100,
          cached: 20,
          unreported: 0,
          computed: 80,
          total: 110,
          cacheReported: true,
          cacheRate: 0.2,
          share: 1,
        },
        {
          sparkId: "spark-1",
          port: 8888,
          models: ["local-model"],
          generated: 5,
          prompt: 50,
          cached: 0,
          unreported: 50,
          computed: 0,
          total: 55,
          cacheReported: false,
          cacheRate: null,
          share: 0.5,
        },
      ]}
      sparkName={(id) => (id === "spark-1" ? "DGX Spark" : "OpenCode usage (usage.csv)")}
      knownSpark={(id) => id === "spark-1"}
      onSelectModel={onSelectModel}
    />
  );
  const rows = [...container.querySelectorAll("tbody tr")];
  expect(rows[0].textContent).toContain("External");
  expect(rows[1].textContent).not.toContain("External");

  const chip = [...rows[0].querySelectorAll("button")].find((b) => b.textContent === "gpt-6-luna")!;
  act(() => chip.click());
  expect(onSelectModel).toHaveBeenCalledWith("gpt-6-luna");
});
