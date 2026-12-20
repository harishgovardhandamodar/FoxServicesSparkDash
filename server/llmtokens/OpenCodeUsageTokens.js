/**
 * OpenCodeUsageTokens — imports an OpenCode usage CSV export into the
 * llm-token-totals ledger.
 *
 * Local-only module. OpenCode's usage export is a daily per-user/model table:
 *   day, user_type, user_id, user_name, provider, model, requests,
 *   input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens,
 *   cache_write_1h_tokens, cost_micro_cents, cost_usd
 *
 * Only usage counters are imported; user identity columns are never stored or
 * logged. `input_tokens` excludes the cache columns, so the ledger's prompt
 * bucket is input + cache_read + cache_write_5m + cache_write_1h, the cached
 * subset is cache_read (a measured 0 when the CSV carries the cache column),
 * and completion is output_tokens. The CSV's reported cost is not imported;
 * Cost compare prices the same token totals against hosted-model catalog rates.
 *
 * The CSV is a full export that is replaced as a whole, so each changed file
 * rebuilds the `opencode-usage` series instead of crediting deltas. Its SHA-256
 * fingerprint lives in config/opencode-usage-tokens.json (gitignored). Daily
 * buckets preserve each row's real UTC day; the CSV has no hourly data, so
 * hourly windows never invent OpenCode traffic. An export with no usage rows
 * imports nothing (and never creates an empty series).
 */
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { atomicWrite } from "../util/atomicWrite.js";
import { addTokens } from "../../src/shared/tokenFormat.js";
import { OPENCODE_USAGE_SOURCE_ID } from "../../src/shared/tokenSources.js";
import { OPENCODE_USAGE_TOKENS_JSON_PATH } from "../config.js";

export const OPENCODE_SOURCE_ID = OPENCODE_USAGE_SOURCE_ID;
/** External export with no network endpoint; 0 is the ledger's sentinel. */
export const OPENCODE_SOURCE_PORT = 0;
export const OPENCODE_POLL_INTERVAL_MS = 60_000;
const STATE_VERSION = 1;
const ERROR_LOG_INTERVAL_MS = 5 * 60_000;
const MODEL_ID_MAX_LEN = 200;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function finiteNonNegInt(value) {
  const n = Number(String(value ?? "").trim());
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function validDay(value) {
  const day = String(value ?? "").trim();
  if (!DAY_RE.test(day)) return null;
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10) === day ? day : null;
}

/** Minimal RFC-4180 CSV parser (quoted fields, doubled quotes, CRLF, BOM). */
export function parseCsvRows(text) {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== "") rows.push(row);
  }
  return rows;
}

/**
 * Parse an OpenCode usage CSV into lifetime per-model rows and per-UTC-day
 * buckets in the ledger's creditExternal shape. Rows with invalid days or no
 * prompt/completion tokens are ignored; identity columns are never read.
 *
 * @param {string} text
 * @returns {{ models: Array<{ modelId: string, promptTokens: number, completionTokens: number, cachedTokens: number, cacheReported: boolean }>, buckets: Array<{ dayKey: string, modelId: string, promptTokens: number, completionTokens: number, cachedTokens: number, cacheReported: boolean }>, rowCount: number }}
 */
export function parseOpenCodeCsv(text) {
  const rows = parseCsvRows(text);
  if (rows.length < 2) return { models: [], buckets: [], rowCount: 0 };
  const header = rows[0].map((h) => String(h ?? "").trim().toLowerCase());
  const col = (name) => header.indexOf(name);
  const iDay = col("day");
  const iModel = col("model");
  if (iDay < 0 || iModel < 0) return { models: [], buckets: [], rowCount: 0 };
  const iInput = col("input_tokens");
  const iOutput = col("output_tokens");
  const iCacheRead = col("cache_read_tokens");
  const iCacheWrite5m = col("cache_write_5m_tokens");
  const iCacheWrite1h = col("cache_write_1h_tokens");
  const hasCacheColumn = iCacheRead >= 0;

  const models = new Map();
  const buckets = new Map();
  let rowCount = 0;
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const dayKey = validDay(row[iDay]);
    if (!dayKey) continue;
    const rawModel = String(row[iModel] ?? "").trim();
    const modelId = rawModel.slice(0, MODEL_ID_MAX_LEN) || "unknown";
    const input = iInput >= 0 ? finiteNonNegInt(row[iInput]) : 0;
    const cacheRead = iCacheRead >= 0 ? finiteNonNegInt(row[iCacheRead]) : 0;
    const cacheWrite5m = iCacheWrite5m >= 0 ? finiteNonNegInt(row[iCacheWrite5m]) : 0;
    const cacheWrite1h = iCacheWrite1h >= 0 ? finiteNonNegInt(row[iCacheWrite1h]) : 0;
    const completionTokens = iOutput >= 0 ? finiteNonNegInt(row[iOutput]) : 0;
    const promptTokens = addTokens(
      addTokens(input, cacheRead),
      addTokens(cacheWrite5m, cacheWrite1h)
    );
    if (promptTokens <= 0 && completionTokens <= 0) continue;
    rowCount++;
    const cacheReported = hasCacheColumn;
    const cachedTokens = cacheReported ? Math.min(cacheRead, promptTokens) : 0;

    let model = models.get(modelId);
    if (!model) {
      model = { modelId, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheReported: false };
      models.set(modelId, model);
    }
    model.promptTokens = addTokens(model.promptTokens, promptTokens);
    model.completionTokens = addTokens(model.completionTokens, completionTokens);
    if (cacheReported) {
      model.cacheReported = true;
      model.cachedTokens = addTokens(model.cachedTokens, cachedTokens);
    }

    const bucketKey = `${dayKey}\u0000${modelId}`;
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = { dayKey, modelId, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheReported: false };
      buckets.set(bucketKey, bucket);
    }
    bucket.promptTokens = addTokens(bucket.promptTokens, promptTokens);
    bucket.completionTokens = addTokens(bucket.completionTokens, completionTokens);
    if (cacheReported) {
      bucket.cacheReported = true;
      bucket.cachedTokens = addTokens(bucket.cachedTokens, cachedTokens);
    }
  }
  return { models: [...models.values()], buckets: [...buckets.values()], rowCount };
}

function contentHash(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export class OpenCodeUsageTokenSource {
  /**
   * @param {{ csvPath?: string, statePath?: string, ledger: any, readFile?: (p: string) => string, now?: () => number, hash?: (text: string) => string, logError?: (message: string) => void }} options
   */
  constructor({
    csvPath = process.env.FOXDASH_OPENCODE_USAGE_CSV || "",
    statePath = OPENCODE_USAGE_TOKENS_JSON_PATH,
    ledger,
    readFile = (filePath) => fs.readFileSync(filePath, "utf8"),
    now = Date.now,
    hash = contentHash,
    logError = console.error,
  } = {}) {
    this.csvPath = typeof csvPath === "string" ? csvPath.trim() : "";
    this.statePath = statePath;
    this.ledger = ledger;
    this.readFile = readFile;
    this.now = now;
    this.hash = hash;
    this.logError = logError;
    this.state = this._loadState();
    this._inflight = false;
    this._lastErrorAt = 0;
    this._lastPollAt = null;
    this._lastSuccessAt = null;
    this._lastImportAt = null;
    this._lastError = null;
  }

  _loadState() {
    try {
      if (this.statePath && fs.existsSync(this.statePath)) {
        const raw = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
        if (raw && typeof raw === "object" && typeof raw.hash === "string" && raw.hash) {
          return { version: STATE_VERSION, hash: raw.hash };
        }
      }
    } catch {
      // Corrupt or unreadable state: rebuild from the CSV (rebuilds are idempotent).
    }
    return { version: STATE_VERSION, hash: null };
  }

  _saveState() {
    if (!this.statePath) return;
    try {
      atomicWrite(this.statePath, JSON.stringify(this.state));
    } catch (err) {
      this._log(`state write failed: ${err?.message || err}`);
    }
  }

  _log(message) {
    try {
      this.logError(`[opencode-usage-tokens] ${message}`);
    } catch {
      /* logging must never break polling */
    }
  }

  _logError(message) {
    const now = this.now();
    if (now - this._lastErrorAt < ERROR_LOG_INTERVAL_MS) return;
    this._lastErrorAt = now;
    this._log(message);
  }

  /** Import status for /api/data-sources: file, snapshot hash fingerprint, last outcomes. */
  status() {
    return {
      configured: Boolean(this.csvPath),
      fileName: this.csvPath ? path.basename(this.csvPath) : null,
      hashPrefix: this.state.hash ? String(this.state.hash).slice(0, 12) : null,
      lastPollAt: this._lastPollAt,
      lastSuccessAt: this._lastSuccessAt,
      lastImportAt: this._lastImportAt,
      lastError: this._lastError ? { ...this._lastError } : null,
    };
  }

  /** Forget the imported series + snapshot hash (next poll re-imports the CSV). */
  clear() {
    if (typeof this.ledger?.reset === "function") {
      this.ledger.reset({ sparkId: OPENCODE_SOURCE_ID });
    }
    this.state.hash = null;
    this._saveState();
    this._lastImportAt = null;
    return true;
  }

  /** Read the configured CSV once; when its content changed, rebuild the series. */
  async poll() {
    if (!this.csvPath || this._inflight) return false;
    this._inflight = true;
    this._lastPollAt = this.now();
    try {
      let text;
      try {
        text = this.readFile(this.csvPath);
      } catch (err) {
        this._lastError = { message: `read failed: ${err?.message || err}`, at: this.now() };
        this._logError(`read failed: ${err?.message || err}`);
        return false;
      }
      this._lastSuccessAt = this.now();
      this._lastError = null;
      const hash = this.hash(String(text ?? ""));
      if (hash === this.state.hash) return false;

      const parsed = parseOpenCodeCsv(text);
      if (parsed.models.length === 0 && parsed.buckets.length === 0) {
        // No usage yet (or a temporarily empty export): never create an empty
        // series, and keep previously imported usage untouched.
        return false;
      }
      // The CSV is a complete snapshot: replace our previous import before
      // crediting it so updated exports never double-count.
      if (typeof this.ledger?.reset === "function") {
        this.ledger.reset({ sparkId: OPENCODE_SOURCE_ID });
      }
      const changed = this.ledger.creditExternal(OPENCODE_SOURCE_ID, OPENCODE_SOURCE_PORT, {
        label: `OpenCode usage (${path.basename(this.csvPath)})`,
        models: parsed.models,
        buckets: parsed.buckets,
        now: this.now(),
      });
      if (!changed) return false;
      this.state.hash = hash;
      this._saveState();
      this._lastErrorAt = 0;
      this._lastImportAt = this.now();
      return true;
    } finally {
      this._inflight = false;
    }
  }
}

/**
 * Lifecycle wrapper mirroring the other runtimes: poll on start, then on an
 * interval, and stop cleanly. An empty csvPath disables the import.
 */
export function createOpenCodeUsageTokenRuntime({
  ledger,
  csvPath = process.env.FOXDASH_OPENCODE_USAGE_CSV,
  statePath = OPENCODE_USAGE_TOKENS_JSON_PATH,
  readFile,
  now,
  hash,
  pollIntervalMs = OPENCODE_POLL_INTERVAL_MS,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  logError = console.error,
} = {}) {
  const source = new OpenCodeUsageTokenSource({
    csvPath,
    statePath,
    ledger,
    readFile,
    now,
    hash,
    logError,
  });
  let started = false;
  let stopped = false;
  let timer = null;

  const tick = () => {
    if (stopped) return;
    source.poll().catch((err) => logError("[opencode-usage-tokens] poll failed:", err));
  };

  return {
    source,
    start() {
      if (started || stopped) return false;
      started = true;
      if (!source.csvPath) return false;
      tick();
      timer = setIntervalFn(tick, pollIntervalMs);
      timer?.unref?.();
      return true;
    },
    stop() {
      if (stopped) return false;
      stopped = true;
      if (timer !== null) {
        try {
          clearIntervalFn(timer);
        } catch (err) {
          logError("[opencode-usage-tokens] timer shutdown error:", err);
        }
        timer = null;
      }
      return true;
    },
  };
}
