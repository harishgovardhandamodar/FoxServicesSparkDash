#!/usr/bin/env node
/**
 * Bundle-size budget: fails when the built frontend (dist/) grows past the
 * budget. Sizes are gzip-compressed, which is what browsers download now that
 * the server negotiates compression.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";

const KB = 1024;

/** Budgets in gzip bytes. Keep headroom for small changes while catching regressions. */
export const DEFAULT_BUNDLE_BUDGETS = Object.freeze({
  jsGzipBytes: 750 * KB,
  cssGzipBytes: 90 * KB,
  largestJsGzipBytes: 700 * KB,
  totalGzipBytes: 1200 * KB,
});

function walk(dir, base = dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, base, files);
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

/** Return `{ name, gzipBytes, rawBytes }` for every built file under `distDir`. */
export function collectBundleFiles(distDir) {
  const files = walk(distDir).sort();
  return files.map((file) => {
    const raw = fs.readFileSync(file);
    const gzip = zlib.gzipSync(raw, { level: 9 });
    return {
      name: path.relative(distDir, file).split(path.sep).join("/"),
      gzipBytes: gzip.length,
      rawBytes: raw.length,
    };
  });
}

function categoryOf(name) {
  if (name.endsWith(".js")) return "js";
  if (name.endsWith(".css")) return "css";
  return "other";
}

/** Compare collected files against budgets and return totals plus violation messages. */
export function evaluateBundleBudget(files, budgets = DEFAULT_BUNDLE_BUDGETS) {
  const totals = { jsGzipBytes: 0, cssGzipBytes: 0, largestJsGzipBytes: 0, largestJs: null, totalGzipBytes: 0 };
  for (const file of files) {
    const category = categoryOf(file.name);
    totals.totalGzipBytes += file.gzipBytes;
    if (category === "js") {
      totals.jsGzipBytes += file.gzipBytes;
      if (file.gzipBytes > totals.largestJsGzipBytes) {
        totals.largestJsGzipBytes = file.gzipBytes;
        totals.largestJs = file.name;
      }
    } else if (category === "css") {
      totals.cssGzipBytes += file.gzipBytes;
    }
  }
  const violations = [];
  const check = (label, actual, limit) => {
    if (actual > limit) violations.push(`${label} is ${formatKb(actual)} (budget ${formatKb(limit)})`);
  };
  check("JS gzip total", totals.jsGzipBytes, budgets.jsGzipBytes);
  check("CSS gzip total", totals.cssGzipBytes, budgets.cssGzipBytes);
  check(`largest JS chunk (${totals.largestJs ?? "none"})`, totals.largestJsGzipBytes, budgets.largestJsGzipBytes);
  check("total dist gzip", totals.totalGzipBytes, budgets.totalGzipBytes);
  return { totals, violations, ok: violations.length === 0 };
}

export function formatKb(bytes) {
  return `${(bytes / KB).toFixed(1)} kB`;
}

export function formatBundleReport(files, result) {
  const top = [...files]
    .sort((a, b) => b.gzipBytes - a.gzipBytes)
    .slice(0, 8)
    .map((file) => `  ${formatKb(file.gzipBytes).padStart(9)}  ${file.name}`);
  const lines = [
    "Bundle size (gzip):",
    ...top,
    `  JS total: ${formatKb(result.totals.jsGzipBytes)}`,
    `  CSS total: ${formatKb(result.totals.cssGzipBytes)}`,
    `  Largest JS: ${formatKb(result.totals.largestJsGzipBytes)} (${result.totals.largestJs ?? "none"})`,
    `  All files: ${formatKb(result.totals.totalGzipBytes)}`,
  ];
  if (result.violations.length) {
    lines.push("Bundle budget failed:", ...result.violations.map((violation) => `  - ${violation}`));
  } else {
    lines.push("Bundle budget passed.");
  }
  return lines.join("\n");
}

function main() {
  const distDir = path.resolve(process.argv[2] ?? "dist");
  if (!fs.existsSync(distDir)) {
    console.error(`Bundle budget failed: ${distDir} does not exist. Run "npm run build" first.`);
    process.exitCode = 1;
    return;
  }
  const files = collectBundleFiles(distDir);
  const result = evaluateBundleBudget(files);
  console.log(formatBundleReport(files, result));
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
