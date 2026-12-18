import { act } from "react";
import { expect, it } from "vitest";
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
