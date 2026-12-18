import { test } from "node:test";
import { strict as assert } from "node:assert";
import fs from "fs";
import os from "os";
import path from "path";
import { LlmTokenLedger } from "../LlmTokenLedger.js";
import {
  OPENCODE_SOURCE_ID,
  OpenCodeUsageTokenSource,
  createOpenCodeUsageTokenRuntime,
  parseCsvRows,
  parseOpenCodeCsv,
} from "../OpenCodeUsageTokens.js";

const NOW = Date.UTC(2026, 11, 18, 12, 0);
const HEADER =
  "day,user_type,user_id,user_name,provider,model,requests,input_tokens,output_tokens,cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens,cost_micro_cents,cost_usd";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "opencode-usage-tokens-"));
}

function csv(...rows) {
  return [HEADER, ...rows].join("\n") + "\n";
}

const SAMPLE = csv(
  "2026-12-18,member,acc_1,user@example.com,opencode-go,gpt-6-luna,1,724,15,100,50,25,7990,0.0000799",
  "2026-12-17,member,acc_1,user@example.com,opencode-go,gpt-6-luna,2,100,10,0,0,0,10,0.00001",
  "2026-12-18,service_account,acc_2,service@example.com,opencode,big-pickle,3,50,5,0,0,0,0,0",
  "not-a-day,member,acc_1,user@example.com,opencode-go,gpt-6-luna,1,999,99,0,0,0,0,0",
  "2026-12-18,member,acc_1,user@example.com,opencode-go,zero-model,1,0,0,0,0,0,0,0"
);

test("parseCsvRows handles BOM, CRLF and quoted fields", () => {
  const rows = parseCsvRows('\uFEFFa,b,c\r\n1,"x,y","he said ""hi"""\r\n');
  assert.deepEqual(rows, [
    ["a", "b", "c"],
    ["1", "x,y", 'he said "hi"'],
  ]);
});

test("parseOpenCodeCsv sums prompt from input + cache columns and keeps measured cache", () => {
  const parsed = parseOpenCodeCsv(SAMPLE);
  assert.equal(parsed.rowCount, 3);
  const byModel = Object.fromEntries(parsed.models.map((m) => [m.modelId, m]));
  // 724 input + 100 cache read + 50 5m write + 25 1h write = 899 prompt.
  assert.deepEqual(byModel["gpt-6-luna"], {
    modelId: "gpt-6-luna",
    promptTokens: 999,
    completionTokens: 25,
    cachedTokens: 100,
    cacheReported: true,
  });
  // A measured cache miss stays reported (0 cached, not "unknown").
  assert.deepEqual(byModel["big-pickle"], {
    modelId: "big-pickle",
    promptTokens: 50,
    completionTokens: 5,
    cachedTokens: 0,
    cacheReported: true,
  });
  assert.equal(byModel["zero-model"], undefined);
  assert.equal(parsed.buckets.length, 3);
  const day18 = parsed.buckets.find((b) => b.dayKey === "2026-12-18" && b.modelId === "gpt-6-luna");
  assert.equal(day18.promptTokens, 899);
  assert.equal(day18.cachedTokens, 100);
  assert.equal(parsed.buckets.find((b) => b.dayKey === "not-a-day"), undefined);
  // Identity columns are never carried into the ledger payload.
  assert.ok(!JSON.stringify(parsed).includes("user@example.com"));
  assert.ok(!JSON.stringify(parsed).includes("acc_1"));
});

test("parseOpenCodeCsv treats a missing cache column as an unreported split", () => {
  const parsed = parseOpenCodeCsv(
    "day,model,input_tokens,output_tokens\n2026-12-18,gpt-6-luna,10,2\n"
  );
  assert.deepEqual(parsed.models[0], {
    modelId: "gpt-6-luna",
    promptTokens: 10,
    completionTokens: 2,
    cachedTokens: 0,
    cacheReported: false,
  });
});

test("OpenCodeUsageTokenSource imports lifetime totals, daily buckets and measured cache", async () => {
  const dir = tmpDir();
  const csvPath = path.join(dir, "usage.csv");
  fs.writeFileSync(csvPath, SAMPLE);
  const ledger = new LlmTokenLedger(path.join(dir, "totals.json"));
  const source = new OpenCodeUsageTokenSource({
    csvPath,
    statePath: path.join(dir, "state.json"),
    ledger,
    now: () => NOW,
  });

  assert.equal(await source.poll(), true);
  const series = () =>
    ledger.snapshot("all", NOW).series.find((s) => s.sparkId === OPENCODE_SOURCE_ID);
  const all = series();
  assert.equal(all.port, 0);
  assert.equal(all.external, true);
  assert.equal(all.label, "OpenCode usage (usage.csv)");
  const luna = all.models.find((m) => m.modelId === "gpt-6-luna");
  assert.equal(luna.promptTokens, 999);
  assert.equal(luna.completionTokens, 25);
  assert.equal(luna.cachedTokens, 100);
  assert.equal(luna.cacheReported, true);
  assert.equal(luna.unreportedPromptTokens, 0);
  assert.equal(all.totals.cacheReported, true);

  // Daily windows see the real UTC days; the CSV has no hourly rows.
  const seven = ledger.snapshot("7d", NOW).series.find((s) => s.sparkId === OPENCODE_SOURCE_ID);
  assert.equal(seven.models.find((m) => m.modelId === "gpt-6-luna").promptTokens, 999);
  const history = ledger.history(NOW);
  assert.deepEqual([...new Set(history.day.map((r) => r.t))], ["2026-12-17", "2026-12-18"]);
  assert.equal(history.hour.length, 0);
  const dayRow = history.day.find((r) => r.t === "2026-12-18" && r.modelId === "gpt-6-luna");
  assert.equal(dayRow.cachedTokens, 100);
  assert.equal(dayRow.cacheReported, true);
  assert.equal(dayRow.unreportedPromptTokens, 0);

  // The fingerprint persists across a restart.
  assert.equal(await source.poll(), false);
  ledger.flush();
  const reloaded = new LlmTokenLedger(ledger.filePath);
  const reloadedLuna = reloaded
    .snapshot("all", NOW)
    .series.find((s) => s.sparkId === OPENCODE_SOURCE_ID)
    .models.find((m) => m.modelId === "gpt-6-luna");
  assert.equal(reloadedLuna.cachedTokens, 100);
  assert.equal(reloadedLuna.cacheReported, true);
});

test("OpenCodeUsageTokenSource rebuilds, rather than double-counts, a changed export", async () => {
  const dir = tmpDir();
  const csvPath = path.join(dir, "usage.csv");
  fs.writeFileSync(
    csvPath,
    csv("2026-12-18,member,acc_1,user@example.com,opencode-go,old-model,1,1000,100,0,0,0,0,0")
  );
  const ledger = new LlmTokenLedger(path.join(dir, "totals.json"));
  const source = new OpenCodeUsageTokenSource({
    csvPath,
    statePath: path.join(dir, "state.json"),
    ledger,
    now: () => NOW,
  });
  await source.poll();
  const get = () =>
    ledger.snapshot("all", NOW).series.find((s) => s.sparkId === OPENCODE_SOURCE_ID);
  assert.deepEqual(get().models.map((m) => m.modelId), ["old-model"]);

  fs.writeFileSync(
    csvPath,
    csv("2026-12-18,member,acc_1,user@example.com,opencode-go,new-model,1,7,3,0,0,0,0,0")
  );
  assert.equal(await source.poll(), true);
  assert.deepEqual(get().models.map((m) => m.modelId), ["new-model"]);
  assert.equal(get().models[0].promptTokens, 7);
  assert.equal(get().models[0].completionTokens, 3);
});

test("OpenCodeUsageTokenSource ignores an empty export and never creates a series", async () => {
  const dir = tmpDir();
  const csvPath = path.join(dir, "usage.csv");
  fs.writeFileSync(csvPath, HEADER + "\n");
  const ledger = new LlmTokenLedger(path.join(dir, "totals.json"));
  const source = new OpenCodeUsageTokenSource({
    csvPath,
    statePath: path.join(dir, "state.json"),
    ledger,
    now: () => NOW,
  });
  assert.equal(await source.poll(), false);
  assert.equal(
    ledger.snapshot("all", NOW).series.find((s) => s.sparkId === OPENCODE_SOURCE_ID),
    undefined
  );
});

test("OpenCodeUsageTokenSource keeps imported usage when the file becomes unreadable", async () => {
  const dir = tmpDir();
  const csvPath = path.join(dir, "usage.csv");
  fs.writeFileSync(csvPath, SAMPLE);
  const ledger = new LlmTokenLedger(path.join(dir, "totals.json"));
  const errors = [];
  let fail = false;
  const source = new OpenCodeUsageTokenSource({
    csvPath,
    statePath: path.join(dir, "state.json"),
    ledger,
    now: () => NOW,
    readFile: (file) => {
      if (fail) throw new Error("EACCES");
      return fs.readFileSync(file, "utf8");
    },
    logError: (message) => errors.push(message),
  });
  await source.poll();
  fail = true;
  assert.equal(await source.poll(), false);
  assert.equal(await source.poll(), false);
  assert.equal(errors.length, 1); // throttled
  assert.ok(errors[0].includes("EACCES"));
  const series = ledger.snapshot("all", NOW).series.find((s) => s.sparkId === OPENCODE_SOURCE_ID);
  assert.equal(series.models.find((m) => m.modelId === "gpt-6-luna").promptTokens, 999);
});

test("createOpenCodeUsageTokenRuntime is a no-op without a configured CSV", () => {
  const dir = tmpDir();
  const ledger = new LlmTokenLedger(path.join(dir, "totals.json"));
  const runtime = createOpenCodeUsageTokenRuntime({
    ledger,
    csvPath: "",
    statePath: path.join(dir, "state.json"),
    setIntervalFn: () => {
      throw new Error("should not schedule");
    },
  });
  assert.equal(runtime.start(), false);
  assert.equal(runtime.stop(), true);
});

test("createOpenCodeUsageTokenRuntime starts polling and stops its timer", () => {
  const dir = tmpDir();
  const ledger = new LlmTokenLedger(path.join(dir, "totals.json"));
  const csvPath = path.join(dir, "usage.csv");
  fs.writeFileSync(csvPath, SAMPLE);
  let interval = null;
  let cleared = null;
  const runtime = createOpenCodeUsageTokenRuntime({
    ledger,
    csvPath,
    statePath: path.join(dir, "state.json"),
    now: () => NOW,
    setIntervalFn: (fn, ms) => {
      interval = { fn, ms };
      return { unref() {} };
    },
    clearIntervalFn: (timer) => {
      cleared = timer;
    },
  });
  assert.equal(runtime.start(), true);
  assert.equal(interval.ms, 60_000);
  assert.equal(runtime.stop(), true);
  assert.notEqual(cleared, null);
  assert.equal(runtime.stop(), false);
});
