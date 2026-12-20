/**
 * Browser CSV download helper. Files are named with a UTC timestamp so repeated
 * exports for different ranges/views stay distinct on disk.
 */

export interface CsvDownloadDeps {
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  document?: Document;
  scheduleRevoke?: (revoke: () => void, delayMs: number) => void;
}

/** Filesystem-safe UTC timestamp, e.g. `2026-12-20t11-55-00z`. */
export function fileStamp(ms: number = Date.now()): string {
  const iso = new Date(ms).toISOString();
  return iso.replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-").toLowerCase();
}

/** `<parts…>-<UTC stamp>.csv`, with unsafe characters collapsed to hyphens. */
export function csvFilename(parts: readonly (string | number | null | undefined)[], now: number = Date.now()): string {
  const clean = parts.flatMap((part) => {
    if (part == null) return [];
    const value = String(part)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "");
    return value ? [value] : [];
  });
  clean.push(fileStamp(now));
  return `${clean.join("-")}.csv`;
}

/** Trigger a browser download for `csv` and revoke its object URL shortly after. */
export function downloadCsv(fileName: string, csv: string, deps: CsvDownloadDeps = {}): void {
  downloadText(fileName, csv, "text/csv;charset=utf-8", deps);
}

/** Trigger a browser download for arbitrary text (Markdown reports, JSON) and revoke its object URL shortly after. */
export function downloadText(fileName: string, text: string, mime = "text/plain;charset=utf-8", deps: CsvDownloadDeps = {}): void {
  const doc = deps.document ?? document;
  const create = deps.createObjectURL ?? ((blob: Blob) => URL.createObjectURL(blob));
  const revoke = deps.revokeObjectURL ?? ((url: string) => URL.revokeObjectURL(url));
  const schedule =
    deps.scheduleRevoke ??
    ((fn: () => void, delayMs: number) => {
      setTimeout(fn, delayMs);
    });
  const blob = new Blob([text], { type: mime });
  const url = create(blob);
  const link = doc.createElement("a");
  link.href = url;
  link.download = fileName;
  link.style.display = "none";
  doc.body.appendChild(link);
  link.click();
  link.remove();
  schedule(() => revoke(url), 10_000);
}
