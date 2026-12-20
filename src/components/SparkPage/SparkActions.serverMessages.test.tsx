import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError, clearSparkMaintenance, setSparkMaintenance, wakeSpark, shutdownSpark } from "../../api/client";
import { setLocale } from "../../i18n";
import { makeSpark } from "../../testing/fixtures";
import { flush, render } from "../../testing/render";
import { SparkActions } from "./SparkActions";

vi.mock(import("../../api/client"), async (importOriginal) => ({
  ...await importOriginal(),
  wakeSpark: vi.fn(),
  shutdownSpark: vi.fn(),
  setSparkMaintenance: vi.fn(),
  clearSparkMaintenance: vi.fn(),
}));
afterEach(async () => { await act(() => setLocale("en")); vi.resetAllMocks(); });

it("rerenders stored API descriptors without repeating a power action", async () => {
  await act(() => setLocale("en"));
  vi.mocked(wakeSpark).mockRejectedValue(new ApiError("Spark not found", 404, undefined, false, { error: { key: "server.error.sparkNotFound" } }));
  const spark = { ...makeSpark("raw-host", false), kind: "host" as const };
  const { container } = render(<SparkActions spark={spark} />);
  act(() => [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Wake"))!.click());
  await flush();
  expect(container.textContent).toContain("Spark not found");
  await act(() => setLocale("zh-CN"));
  expect(container.textContent).toContain("找不到 Spark");
  await act(() => setLocale("en"));
  expect(container.textContent).toContain("Spark not found");
  expect(wakeSpark).toHaveBeenCalledExactlyOnceWith("raw-host");
});

it("keeps translated action controls alongside server descriptors", async () => {
  await act(() => setLocale("en"));
  const { container } = render(<SparkActions spark={makeSpark("raw-model-host")} onEdit={() => {}} />);
  expect(container.textContent).toContain("Edit");
  expect(container.textContent).toContain("Shut down");
  await act(() => setLocale("zh-CN"));
  expect(container.textContent).toContain("编辑");
  expect(container.textContent).toContain("关机");
  expect(container.textContent).not.toContain("Shut down");
  expect(shutdownSpark).not.toHaveBeenCalled();
  expect(wakeSpark).not.toHaveBeenCalled();
});

it("starts and ends a maintenance window from the actions cluster", async () => {
  await act(() => setLocale("en"));
  vi.mocked(setSparkMaintenance).mockResolvedValue({ id: "raw-model-host", maintenanceUntil: Date.now() + 3_600_000 });
  const { container } = render(<SparkActions spark={makeSpark("raw-model-host")} onEdit={() => {}} />);
  const maint = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Maintenance"))!;
  act(() => maint.click());
  const hour = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "1 hour")!;
  act(() => hour.click());
  await flush();
  expect(setSparkMaintenance).toHaveBeenCalledWith("raw-model-host", 60);

  vi.mocked(clearSparkMaintenance).mockResolvedValue({ id: "raw-model-host", maintenanceUntil: null });
  const held = { ...makeSpark("raw-model-host"), maintenanceUntil: Date.now() + 3_600_000 };
  const second = render(<SparkActions spark={held} onEdit={() => {}} />);
  const maint2 = [...second.container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Maintenance"))!;
  act(() => maint2.click());
  expect(second.container.textContent).toContain("Maintenance until");
  const end = [...second.container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "End maintenance")!;
  act(() => end.click());
  await flush();
  expect(clearSparkMaintenance).toHaveBeenCalledWith("raw-model-host");
});
