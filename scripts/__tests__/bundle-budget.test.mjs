import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  collectBundleFiles,
  DEFAULT_BUNDLE_BUDGETS,
  evaluateBundleBudget,
  formatBundleReport,
} from "../bundle-size.mjs";
import { buildBundleAnalysis, formatBundleAnalysis } from "../bundle-analysis.mjs";

const KB = 1024;

test("evaluateBundleBudget passes within budget and explains each violation", () => {
  const files = [
    { name: "assets/index-abc.js", gzipBytes: 400 * KB },
    { name: "assets/index-abc.css", gzipBytes: 40 * KB },
    { name: "assets/font.woff2", gzipBytes: 20 * KB },
  ];
  const ok = evaluateBundleBudget(files);
  assert.equal(ok.ok, true);
  assert.equal(ok.totals.jsGzipBytes, 400 * KB);
  assert.equal(ok.totals.cssGzipBytes, 40 * KB);
  assert.equal(ok.totals.largestJs, "assets/index-abc.js");
  assert.equal(ok.totals.totalGzipBytes, 460 * KB);
  assert.match(formatBundleReport(files, ok), /Bundle budget passed\./);

  const over = evaluateBundleBudget(
    [
      { name: "assets/a.js", gzipBytes: 800 * KB },
      { name: "assets/b.js", gzipBytes: 500 * KB },
      { name: "assets/app.css", gzipBytes: 120 * KB },
    ],
    DEFAULT_BUNDLE_BUDGETS
  );
  assert.equal(over.ok, false);
  assert.equal(over.violations.length, 4);
  assert.match(over.violations.join("\n"), /JS gzip total/);
  assert.match(over.violations.join("\n"), /CSS gzip total/);
  assert.match(over.violations.join("\n"), /largest JS chunk/);
  assert.match(over.violations.join("\n"), /total dist gzip/);
  assert.match(formatBundleReport([], over), /Bundle budget failed:/);
});

test("collectBundleFiles reads nested dist files and records gzip sizes", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "foxdash-bundle-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  await mkdir(path.join(tmp, "assets"));
  await writeFile(path.join(tmp, "index.html"), "<!doctype html>");
  await writeFile(path.join(tmp, "assets", "index-abc.js"), "console.log('hello');\n".repeat(100));
  const files = collectBundleFiles(tmp);
  assert.deepEqual(files.map((file) => file.name), ["assets/index-abc.js", "index.html"]);
  const js = files.find((file) => file.name.endsWith(".js"));
  assert.ok(js.gzipBytes > 0 && js.gzipBytes < js.rawBytes);
});

test("bundle analysis ranks files by gzip weight with categories and ratios", () => {
  const files = [
    { name: "assets/main-abc.js", gzipBytes: 300 * KB, rawBytes: 1200 * KB },
    { name: "assets/bench-def.js", gzipBytes: 180 * KB, rawBytes: 720 * KB },
    { name: "assets/app.css", gzipBytes: 30 * KB, rawBytes: 150 * KB },
    { name: "assets/font.woff2", gzipBytes: 20 * KB, rawBytes: 80 * KB },
  ];
  const analysis = buildBundleAnalysis(files);
  assert.equal(analysis.ok, true);
  assert.deepEqual(
    analysis.entries.map((entry) => entry.name),
    ["assets/main-abc.js", "assets/bench-def.js", "assets/app.css", "assets/font.woff2"]
  );
  assert.deepEqual(
    analysis.entries.map((entry) => entry.category),
    ["js", "js", "css", "font"]
  );
  assert.equal(analysis.entries[0].gzipShare, 0.25);
  const report = formatBundleAnalysis(analysis);
  assert.match(report, /Bundle analysis/);
  assert.match(report, /assets\/bench-def\.js/);
  assert.match(report, /Bundle budget: passed/);

  const failed = buildBundleAnalysis([
    { name: "assets/main.js", gzipBytes: 800 * KB, rawBytes: 2000 * KB },
  ]);
  assert.equal(failed.ok, false);
  assert.match(formatBundleAnalysis(failed), /Bundle budget: failed/);
});
