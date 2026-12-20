#!/usr/bin/env node
/**
 * Human- and machine-readable breakdown of every file in the built frontend.
 * Complements the bundle-size budget: same raw/gzip measurements, sorted by
 * download weight, with a `--json` mode for CI artifacts or scripts.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  collectBundleFiles,
  evaluateBundleBudget,
  formatBundleReport,
  formatKb,
} from "./bundle-size.mjs";

function categoryOf(name) {
  if (name.endsWith(".js")) return "js";
  if (name.endsWith(".css")) return "css";
  if (/\.(woff2?|ttf|otf)$/i.test(name)) return "font";
  return "other";
}

export function buildBundleAnalysis(files, budgets) {
  const result = evaluateBundleBudget(files, budgets);
  const entries = [...files]
    .sort((a, b) => b.gzipBytes - a.gzipBytes || a.name.localeCompare(b.name))
    .map((file) => ({
      name: file.name,
      category: categoryOf(file.name),
      rawBytes: file.rawBytes ?? 0,
      gzipBytes: file.gzipBytes,
      gzipShare: file.rawBytes ? Number((file.gzipBytes / file.rawBytes).toFixed(3)) : null,
    }));
  return { entries, totals: result.totals, violations: result.violations, ok: result.ok };
}

export function formatBundleAnalysis(analysis) {
  const lines = ["Bundle analysis (sorted by gzip size):"];
  for (const entry of analysis.entries) {
    const ratio = entry.gzipShare != null ? `${Math.round(entry.gzipShare * 100)}%` : "—";
    lines.push(
      `  ${formatKb(entry.gzipBytes).padStart(9)} gzip  ${formatKb(entry.rawBytes).padStart(9)} raw  ${ratio.padStart(4)}  ${entry.category.padEnd(5)}  ${entry.name}`
    );
  }
  lines.push(
    `Files: ${analysis.entries.length}`,
    `Compressed total: ${formatKb(analysis.totals.totalGzipBytes)}`,
    analysis.ok ? "Bundle budget: passed" : `Bundle budget: failed (${analysis.violations.join("; ")})`
  );
  return lines.join("\n");
}

function main() {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const distDir = path.resolve(args.find((arg) => !arg.startsWith("--")) ?? "dist");
  if (!fs.existsSync(distDir)) {
    console.error(`Bundle analysis failed: ${distDir} does not exist. Run "npm run build" first.`);
    process.exitCode = 1;
    return;
  }
  const files = collectBundleFiles(distDir);
  const analysis = buildBundleAnalysis(files);
  if (json) {
    console.log(JSON.stringify(analysis, null, 2));
  } else {
    console.log(formatBundleAnalysis(analysis));
    console.log("");
    console.log(formatBundleReport(files, { totals: analysis.totals, violations: analysis.violations, ok: analysis.ok }));
  }
  if (!analysis.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
