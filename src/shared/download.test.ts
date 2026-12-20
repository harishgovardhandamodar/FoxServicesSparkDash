import { describe, expect, it, vi } from "vitest";
import { csvFilename, downloadCsv, fileStamp } from "./download";

describe("csvFilename", () => {
  it("builds lowercase dashed names with a UTC timestamp", () => {
    const now = Date.UTC(2026, 11, 20, 11, 55, 0);
    expect(fileStamp(now)).toBe("2026-12-20t11-55-00z");
    expect(csvFilename(["FoxDash", "Cost", "deepseek/deepseek-v4.1", "7d"], now)).toBe(
      "foxdash-cost-deepseek-deepseek-v4.1-7d-2026-12-20t11-55-00z.csv"
    );
  });

  it("drops empty parts and trims leading punctuation", () => {
    expect(csvFilename(["foxdash", "", null, undefined, "--weird name!--"], Date.UTC(2026, 0, 2, 3, 4, 5))).toBe(
      "foxdash-weird-name-2026-01-02t03-04-05z.csv"
    );
  });
});

describe("downloadCsv", () => {
  it("clicks a hidden anchor for a CSV blob and revokes the URL afterwards", async () => {
    let captured: Blob | null = null;
    const clicked: { href: string; download: string; connected: boolean }[] = [];
    const revoked: string[] = [];
    const scheduled: { fn: () => void; delay: number }[] = [];
    const anchor = {
      href: "",
      download: "",
      style: { display: "" },
      click: vi.fn(),
      remove: vi.fn(),
    };
    const doc = {
      createElement: vi.fn(() => anchor),
      body: { appendChild: vi.fn() },
    } as unknown as Document;
    anchor.click.mockImplementation(() => {
      clicked.push({ href: anchor.href, download: anchor.download, connected: anchor.style.display === "none" });
    });

    downloadCsv("foxdash-tokens.csv", "a,b\n1,2\n", {
      document: doc,
      createObjectURL: (blob) => {
        captured = blob;
        return "blob:csv";
      },
      revokeObjectURL: (url) => revoked.push(url),
      scheduleRevoke: (fn, delay) => scheduled.push({ fn, delay }),
    });

    expect(doc.createElement).toHaveBeenCalledWith("a");
    expect(anchor.href).toBe("blob:csv");
    expect(anchor.download).toBe("foxdash-tokens.csv");
    expect(clicked).toEqual([{ href: "blob:csv", download: "foxdash-tokens.csv", connected: true }]);
    expect(doc.body.appendChild).toHaveBeenCalledWith(anchor);
    expect(anchor.remove).toHaveBeenCalledTimes(1);
    expect(captured).not.toBeNull();
    expect(captured!.type).toBe("text/csv;charset=utf-8");
    expect(await captured!.text()).toBe("a,b\n1,2\n");
    expect(revoked).toEqual([]);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].delay).toBe(10_000);
    scheduled[0].fn();
    expect(revoked).toEqual(["blob:csv"]);
  });
});
