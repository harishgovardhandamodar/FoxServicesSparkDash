/**
 * LlmTokenLedger — cumulative prompt/completion token totals per model.
 *
 * Local-only foxdash module (kept outside upstream-touched files so an
 * upstream pull only needs the documented anchor lines — see README.md).
 *
 * How it works: LlmProbe already reports cumulative server counters in every
 * snapshot (`totalOutputTokens`, and `totalPromptTokens` added locally). This
 * ledger diffs consecutive observations per (sparkId, port) series and credits
 * the delta to the model the server reported at that moment. Counters that go
 * backwards mean the engine restarted — the baseline is re-seeded without
 * crediting anything.
 *
 * Storage shape (config/llm-token-totals.json):
 * {
 *   "version": 1,
 *   "series": {
 *     "<sparkId>:<port>": {
 *       "updatedAt": 1730000000000,
 *       "lastModelId": "org/model",
 *       "counters": { "output": 1234, "prompt": 5678, "cached": 900, "cachedSource": null },
 *       "models": {
 *         "org/model": {
 *           "promptTokens": 5678, "completionTokens": 1234,
 *           "cachedTokens": 900, "cacheReported": true,
 *           "unreportedPromptTokens": 0, "lastSeenAt": ...
 *         }
 *       }
 *     }
 *   }
 * }
 *
 * `cacheReported` says whether `cachedTokens` was measured at all: engines that never
 * publish a prefix-cache counter (many OpenAI-compatible builds report the split only
 * per response) leave it false, so a 0 there must not read as "0 % hit rate".
 *
 * `unreportedPromptTokens` are the prompt tokens credited by samples that had no cached delta
 * to go with them (the engine published no counter then). They are neither cached nor
 * computed, so a series that gained or lost the counter part way through still splits
 * honestly: computed = prompt - cached - unreported.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { atomicWrite, quarantineCorrupt } from "../util/atomicWrite.js";
import { addTokens, addTokensTo } from "../../src/shared/tokenFormat.js";
import { OPENCODE_USAGE_SOURCE_ID } from "../../src/shared/tokenSources.js";
import { LLM_TOKEN_JSON_PATH } from "../config.js";

const FLUSH_MS = 30_000;
const MAX_MODELS_PER_SERIES = 100;
const MAX_SERIES = 200;
/** Daily per-model buckets retained for range queries (covers "last month" + margin). */
export const MAX_DAILY_DAYS = 35;
/** Hourly per-model buckets (UTC hour keys) kept for the detailed token page's "last 24 h" view. */
export const MAX_HOURLY_HOURS = 72;

/** Retention bounds (Settings → Retention); defaults are the historical maxima above. */
export const RETENTION_DAYS_MIN = 7;
export const RETENTION_DAYS_MAX = 90;
export const RETENTION_HOURS_MIN = 24;
export const RETENTION_HOURS_MAX = 240;

export function clampRetentionDays(value, fallback = MAX_DAILY_DAYS) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(RETENTION_DAYS_MAX, Math.max(RETENTION_DAYS_MIN, n)) : fallback;
}

export function clampRetentionHours(value, fallback = MAX_HOURLY_HOURS) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(RETENTION_HOURS_MAX, Math.max(RETENTION_HOURS_MIN, n)) : fallback;
}
/** Any per-sample delta above this is a counter anomaly, not real traffic. */
const MAX_CREDITABLE_DELTA = 1e9;
const UNKNOWN_MODEL = "unknown";
const MODEL_ID_MAX_LEN = 200;

/** Valid range keys for GET /api/llm-token-totals?range=… ("all" = lifetime). */
export function normalizeLlmTokenRange(value) {
  return value === "today" ||
    value === "1h" ||
    value === "6h" ||
    value === "7d" ||
    value === "14d" ||
    value === "30d"
    ? value
    : "all";
}

/** Number of UTC date keys a range covers (null = lifetime). */
/**
 * Number of UTC hour keys an hour-based range covers (null = not hour-based).
 * "today" is a rolling last-24-hours window (hourly buckets), NOT the UTC
 * calendar day — it matches the overview "Tokens today" KPI and the selector
 * label "Last 24 hours". Bucket granularity is one hour, so a range spans
 * between N-1 and N hours of real time.
 */
function rangeHourCount(range) {
  if (range === "today") return 24;
  if (range === "6h") return 6;
  if (range === "1h") return 1;
  return null;
}

function rangeDayCount(range) {
  if (range === "7d") return 7;
  if (range === "14d") return 14;
  if (range === "30d") return 30;
  return null;
}

function utcDateKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/** "2026-10-07T14" — UTC hour bucket key. */
function utcHourKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 13);
}

/** The `cacheReported` flag written by newer versions; absent means "unknown" (older row). */
function cacheReportedField(row) {
  return typeof row?.cacheReported === "boolean" ? { cacheReported: row.cacheReported } : {};
}

/**
 * Whether a row's `cachedTokens` means "this backend measured the prefix-cache split".
 * A row written before the flag existed is trusted when it holds cached tokens;
 * otherwise the endpoint's current counter decides. An engine that never publishes
 * a cached-prompt counter must read as unknown, not as "0 % hits".
 * @param {unknown} row
 * @param {boolean} endpointReports true when the series' cumulative cached counter exists
 */
function cacheReportedOf(row, endpointReports) {
  if (typeof row?.cacheReported === "boolean") return row.cacheReported;
  return (Number(row?.cachedTokens) || 0) > 0 || endpointReports;
}

/**
 * A row's prompt tokens whose cache split was never measured. Rows written before the field
 * existed have only the flag: all of an unreported row's uncached prompt, none of a reported one's.
 * @param {unknown} row
 * @param {boolean} reported the row's cacheReportedOf verdict
 */
function unreportedOf(row, reported) {
  const prompt = Number(row?.promptTokens) || 0;
  const open = Math.max(0, prompt - Math.min(Number(row?.cachedTokens) || 0, prompt));
  const n = Number(row?.unreportedPromptTokens);
  if (Number.isFinite(n) && n >= 0) return Math.min(n, open);
  return reported ? 0 : open;
}

/** The on-disk field, kept only when the row has it (older rows fall back to the flag). */
function unreportedField(row) {
  const n = Number(row?.unreportedPromptTokens);
  return Number.isFinite(n) && n >= 0 ? { unreportedPromptTokens: Math.round(n) } : {};
}

/** Coerce an on-disk { bucketKey: { modelId: row } } map; drops anything malformed. */
function sanitizeBuckets(buckets) {
  const out = {};
  for (const [bucketKey, bucketVal] of Object.entries(buckets)) {
    if (!bucketVal || typeof bucketVal !== "object") continue;
    const models = {};
    for (const [mId, r] of Object.entries(bucketVal)) {
      if (!r || typeof r !== "object") continue;
      const promptTokens = Math.max(0, Math.round(Number(r.promptTokens) || 0));
      const cachedTokens = Math.max(0, Math.round(Number(r.cachedTokens) || 0));
      models[mId] = {
        promptTokens,
        completionTokens: Math.max(0, Math.round(Number(r.completionTokens) || 0)),
        cachedTokens: Math.min(cachedTokens, promptTokens),
        ...cacheReportedField(r),
        ...unreportedField(r),
      };
    }
    out[bucketKey] = models;
  }
  return out;
}

/** Credit one delta set into a { modelId: row } bucket, keeping cached ⊆ prompt. */
function creditBucket(bucket, modelId, dOut, dIn, dCached, cachedReported) {
  const row =
    bucket[modelId] ||
    (bucket[modelId] = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheReported: false, unreportedPromptTokens: 0 });
  if (cachedReported) row.cacheReported = true;
  if (dOut > 0) addTokensTo(row, "completionTokens", dOut);
  if (dIn != null && dIn > 0) addTokensTo(row, "promptTokens", dIn);
  if (!cachedReported && dIn != null && dIn > 0) addTokensTo(row, "unreportedPromptTokens", dIn);
  if (dCached != null && dCached > 0) addTokensTo(row, "cachedTokens", dCached);
  if (row.cachedTokens > row.promptTokens) {
    addTokensTo(row, "promptTokens", row.cachedTokens - row.promptTokens);
  }
  settleUnreported(row);
}

/** Keep cached + unreported within prompt as credits land: a cached backfill explains earlier unmeasured prompt. */
function settleUnreported(row) {
  row.unreportedPromptTokens = Math.min(row.unreportedPromptTokens || 0, Math.max(0, row.promptTokens - row.cachedTokens));
}

/**
 * Give rows written before `unreportedPromptTokens` existed their count, once, at load, so later
 * credits add to it instead of starting from 0. A bucket row knows from its flag. A lifetime row
 * that says unreported is all unknown; one that says reported (it measured some of its traffic)
 * takes the sum of its retained unreported days, a lower bound when older days were pruned.
 */
function backfillUnreported(series) {
  const endpointReports = series.counters.cached != null;
  const unknownByModel = new Map();
  for (const [name, buckets] of [["daily", series.daily], ["hourly", series.hourly]]) {
    for (const models of Object.values(buckets || {})) {
      for (const [modelId, row] of Object.entries(models)) {
        if (!Number.isFinite(row.unreportedPromptTokens)) row.unreportedPromptTokens = unreportedOf(row, cacheReportedOf(row, endpointReports));
        if (name === "daily") unknownByModel.set(modelId, addTokens(unknownByModel.get(modelId) || 0, row.unreportedPromptTokens));
      }
    }
  }
  for (const [modelId, row] of Object.entries(series.models)) {
    if (Number.isFinite(row.unreportedPromptTokens)) continue;
    const reported = cacheReportedOf(row, endpointReports);
    row.unreportedPromptTokens = reported ? unreportedOf({ ...row, unreportedPromptTokens: unknownByModel.get(modelId) || 0 }, true) : unreportedOf(row, false);
  }
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_LEDGER_PATH = LLM_TOKEN_JSON_PATH;

function finiteCount(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Pair each spark's metrics.llm entries with its llmPorts and pull the token
 * counters. Mirrors the FleetEnergy tokenObservation alignment contract:
 * entries[i] <-> llmPorts[i]. Rows without an output counter (probe down,
 * older probe without totalPromptTokens support is fine — only the output
 * counter is mandatory) are skipped.
 * @param {Array<unknown>} snapshots
 * @returns {Array<{ sparkId: string, port: number, modelId: string|null, output: number, prompt: number|null, cached: number|null, cachedSource: string|null }>}
 */
export function extractTokenObservations(snapshots) {
  const rows = [];
  for (const snap of Array.isArray(snapshots) ? snapshots : []) {
    if (!snap || typeof snap !== "object") continue;
    const entries = snap.metrics?.llm;
    const ports = snap.llmPorts;
    if (!Array.isArray(entries) || !Array.isArray(ports)) continue;
    if (entries.length !== ports.length) continue;
    const sparkId = typeof snap.id === "string" ? snap.id : null;
    if (!sparkId) continue;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const port = ports[i];
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      if (entry?.available !== true) continue;
      const output = finiteCount(entry.totalOutputTokens);
      if (output == null) continue;
      const prompt = entry.totalPromptTokens == null ? null : finiteCount(entry.totalPromptTokens);
      const cached = entry.totalCachedTokens == null ? null : finiteCount(entry.totalCachedTokens);
      const cachedSource = typeof entry.totalCachedTokensSource === "string" ? entry.totalCachedTokensSource : null;
      const rawModel = typeof entry.modelId === "string" ? entry.modelId.trim() : "";
      const modelId = rawModel ? rawModel.slice(0, MODEL_ID_MAX_LEN) : null;
      rows.push({ sparkId, port, modelId, output, prompt, cached, cachedSource });
    }
  }
  return rows;
}

function seriesKey(sparkId, port) {
  return `${sparkId}:${port}`;
}

export class LlmTokenLedger {
  /**
   * @param {string} [filePath]
   */
  constructor(filePath = DEFAULT_LEDGER_PATH) {
    this.filePath = filePath;
    /** @type {{ version: number, series: Record<string, unknown> }} */
    this._data = { version: 1, series: {} };
    this._dirty = false;
    this._flushTimer = null;
    /** Consecutive samples that credited the previous model because the probe omitted modelId. */
    this._fallbackStreak = new Map();
    this._retentionDays = MAX_DAILY_DAYS;
    this._retentionHours = MAX_HOURLY_HOURS;
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (!raw || typeof raw !== "object" || !raw.series || typeof raw.series !== "object") return;
      this._data = { version: 1, series: this._sanitize(raw.series) };
    } catch (err) {
      if (err instanceof SyntaxError) quarantineCorrupt(this.filePath, "LlmTokenLedger", err);
      this._data = { version: 1, series: {} };
    }
  }

  /** Coerce an on-disk payload (possibly from an older local version) to the current shape. */
  _sanitize(series) {
    const out = {};
    for (const [key, value] of Object.entries(series)) {
      if (!value || typeof value !== "object") continue;
      const models = {};
      if (value.models && typeof value.models === "object") {
        for (const [modelId, row] of Object.entries(value.models)) {
          if (!row || typeof row !== "object") continue;
          const promptTokens = Math.max(0, Math.round(Number(row.promptTokens) || 0));
          const cachedTokens = Math.max(0, Math.round(Number(row.cachedTokens) || 0));
          models[modelId] = {
            promptTokens,
            completionTokens: Math.max(0, Math.round(Number(row.completionTokens) || 0)),
            // Older files have no cached split; clamp to the prompt bucket.
            cachedTokens: Math.min(cachedTokens, promptTokens),
            lastSeenAt: Number(row.lastSeenAt) || 0,
            ...cacheReportedField(row),
            ...unreportedField(row),
          };
        }
      }
      out[key] = {
        updatedAt: Number(value.updatedAt) || 0,
        lastModelId: typeof value.lastModelId === "string" ? value.lastModelId : null,
        counters: {
          output: finiteCount(value.counters?.output),
          prompt: value.counters?.prompt == null ? null : finiteCount(value.counters.prompt),
          cached: value.counters?.cached == null ? null : finiteCount(value.counters.cached),
          cachedSource: typeof value.counters?.cachedSource === "string" ? value.counters.cachedSource : null,
        },
        models,
      };
      // External sources (Fox-services) are credited from their own API rather
      // than diffed engine counters; keep the marker so they survive a reload.
      if (value.external === true) out[key].external = true;
      if (typeof value.label === "string" && value.label) out[key].label = value.label.slice(0, 200);
      // Range buckets (optional — files written before ranges / hourly lack them).
      if (value.daily && typeof value.daily === "object") out[key].daily = sanitizeBuckets(value.daily);
      if (value.hourly && typeof value.hourly === "object") out[key].hourly = sanitizeBuckets(value.hourly);
      backfillUnreported(out[key]);
    }
    return out;
  }

  /**
   * Reset the counted totals and daily/hourly history, for every series or one Spark's.
   * The engines' own counters are kept as baselines, so the next sample credits only new
   * tokens instead of re-adding everything the engine has served since it started.
   * @param {{ sparkId?: string }} [opts]
   * @returns {number} how many model rows were removed
   */
  reset({ sparkId } = {}) {
    let removed = 0;
    for (const [key, series] of Object.entries(this._data.series)) {
      if (sparkId && !key.startsWith(`${sparkId}:`)) continue;
      removed += Object.keys(series.models || {}).length;
      series.models = {};
      delete series.daily;
      delete series.hourly;
    }
    if (removed > 0) {
      this._dirty = true;
      this.flush();
    }
    return removed;
  }

  _scheduleFlush() {
    if (this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this.flush();
    }, FLUSH_MS);
    this._flushTimer.unref?.();
  }

  flush() {
    if (!this._dirty) return;
    try {
      atomicWrite(this.filePath, JSON.stringify(this._data));
      this._dirty = false;
    } catch (err) {
      console.error("[LlmTokenLedger] write failed:", err.message);
    }
  }

  close() {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    this.flush();
  }

  /**
   * Credit deltas from one batch of observations. Returns true when state changed.
   * @param {Array<{ sparkId: string, port: number, modelId: string|null, output: number, prompt: number|null }>} observations
   * @param {number} [now]
   */
  record(observations, now = Date.now()) {
    let changed = false;
    for (const obs of Array.isArray(observations) ? observations : []) {
      const key = seriesKey(obs.sparkId, obs.port);
      let series = this._data.series[key];
      if (!series) {
        series = {
          updatedAt: 0,
          lastModelId: null,
          counters: { output: null, prompt: null, cached: null, cachedSource: null },
          models: {},
        };
        this._data.series[key] = series;
      }

      // Attribute to the model the server reports now; when the probe could not
      // name one, stick to the series' last known model (never lose attribution).
      // One missing sample is normal. A streak means the probe cannot name the
      // model, so the previous model may be receiving tokens it did not serve.
      const modelId = obs.modelId ?? series.lastModelId ?? UNKNOWN_MODEL;
      if (obs.modelId) {
        series.lastModelId = obs.modelId;
        this._fallbackStreak.delete(key);
      } else if (series.lastModelId) {
        const streak = (this._fallbackStreak.get(key) || 0) + 1;
        this._fallbackStreak.set(key, streak);
        if (streak === 2) {
          console.warn(
            `[llm-tokens] ${key} has no model id for ${streak} samples; crediting ${series.lastModelId}`
          );
        }
      }

      // First observation after start/reload only seeds the baseline.
      if (series.counters.output == null) {
        series.counters.output = obs.output;
        series.counters.prompt = obs.prompt;
        series.counters.cached = obs.cached;
        series.counters.cachedSource = obs.cachedSource ?? null;
        series.updatedAt = now;
        changed = true;
        continue;
      }

      const dOut = obs.output - series.counters.output;
      let dIn =
        obs.prompt != null && series.counters.prompt != null
          ? obs.prompt - series.counters.prompt
          : null;
      // The probe switched the counter it reads cached tokens from (a new
      // foxDash on a running engine, or SGLang publishing its per-request
      // counter after the first cache hit): the two counters differ in scale,
      // so re-baseline the cached counter instead of crediting the jump —
      // the cached ⊆ prompt rule below would otherwise turn it into phantom
      // prompt tokens (#448).
      const cachedSourceChanged = (obs.cachedSource ?? null) !== (series.counters.cachedSource ?? null);
      let dCached =
        obs.cached != null && series.counters.cached != null && !cachedSourceChanged
          ? obs.cached - series.counters.cached
          : null;
      series.counters.output = obs.output;
      series.counters.prompt = obs.prompt;
      series.counters.cached = obs.cached;
      series.counters.cachedSource = obs.cachedSource ?? null;
      series.updatedAt = now;

      // Counter went backwards or jumped implausibly → engine restarted or a
      // counter anomaly: re-seed the baseline and credit nothing.
      if (dOut < 0 || dOut > MAX_CREDITABLE_DELTA) {
        changed = true;
        continue;
      }
      if (dIn != null && (dIn < 0 || dIn > MAX_CREDITABLE_DELTA)) {
        dIn = null;
      }
      if (dCached != null && (dCached < 0 || dCached > MAX_CREDITABLE_DELTA)) {
        dCached = null;
      }

      if (dOut > 0 || (dIn != null && dIn > 0)) {
        // Only some engine builds publish a cumulative cached-prompt counter. When this
        // one does not, the sample must read as "unknown", not as a cache miss.
        const cachedReported = dCached != null;
        let row = series.models[modelId];
        if (!row) {
          row = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheReported: false, unreportedPromptTokens: 0, lastSeenAt: now };
          series.models[modelId] = row;
        }
        if (cachedReported) row.cacheReported = true;
        if (dOut > 0) addTokensTo(row, "completionTokens", dOut);
        if (dIn != null && dIn > 0) addTokensTo(row, "promptTokens", dIn);
        if (!cachedReported && dIn != null && dIn > 0) addTokensTo(row, "unreportedPromptTokens", dIn);
        if (dCached != null && dCached > 0) addTokensTo(row, "cachedTokens", dCached);
        // Keep cached ⊆ prompt: a bigger cached delta means the backend
        // backfilled cache stats for older traffic (or counted buckets
        // slightly differently). Absorb the excess into the prompt bucket.
        if (row.cachedTokens > row.promptTokens) {
          addTokensTo(row, "promptTokens", row.cachedTokens - row.promptTokens);
        }
        settleUnreported(row);
        row.lastSeenAt = now;

        // Same deltas into the per-UTC-day and per-UTC-hour buckets that power range queries.
        if (!series.daily || typeof series.daily !== "object") series.daily = {};
        const dayKey = utcDateKey(now);
        creditBucket(series.daily[dayKey] || (series.daily[dayKey] = {}), modelId, dOut, dIn, dCached, cachedReported);
        if (!series.hourly || typeof series.hourly !== "object") series.hourly = {};
        const hourKey = utcHourKey(now);
        creditBucket(series.hourly[hourKey] || (series.hourly[hourKey] = {}), modelId, dOut, dIn, dCached, cachedReported);
        changed = true;
      }
    }
    if (changed) {
      this._prune();
      this._dirty = true;
      this._scheduleFlush();
    }
    return changed;
  }

  /**
   * Credit usage imported from an external source (e.g. Fox-services), whose
   * caller has already turned the source's own API into deltas. The series is
   * keyed by `(sourceId, port)` and marked `external` so engine probes never
   * diff its counters. `models` update the lifetime per-model rows; `buckets`
   * update only the per-day/per-hour range buckets, so a historical backfill
   * can place traffic in its real day/hour without double-crediting lifetime.
   *
   * @param {string} sourceId
   * @param {number} port 0 for an imported export with no network endpoint
   * @param {{ label?: string, models?: Array<{modelId: string, promptTokens?: number, completionTokens?: number, cachedTokens?: number, cacheReported?: boolean}>, buckets?: Array<{dayKey?: string, hourKey?: string, modelId: string, promptTokens?: number, completionTokens?: number, cachedTokens?: number, cacheReported?: boolean}>, now?: number }} [credit]
   * @returns {boolean} whether anything changed
   */
  creditExternal(sourceId, port, credit = {}) {
    if (!sourceId) return false;
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 0 || portNum > 65535) return false;
    const now = Number.isFinite(credit?.now) ? credit.now : Date.now();
    const hasTokens = (rows, a, b) =>
      (Array.isArray(rows) ? rows : []).some(
        (r) => Math.max(0, Math.round(Number(r?.[a]) || 0)) + Math.max(0, Math.round(Number(r?.[b]) || 0)) > 0
      );
    if (!hasTokens(credit?.models, "promptTokens", "completionTokens") &&
        !hasTokens(credit?.buckets, "promptTokens", "completionTokens")) {
      return false;
    }
    const key = seriesKey(sourceId, portNum);
    let series = this._data.series[key];
    if (!series) {
      series = {
        updatedAt: 0,
        lastModelId: null,
        counters: { output: null, prompt: null, cached: null, cachedSource: null },
        models: {},
        external: true,
      };
      this._data.series[key] = series;
    }
    series.external = true;
    if (typeof credit?.label === "string" && credit.label) series.label = credit.label.slice(0, 200);

    let changed = false;
    const creditModel = (modelId, promptTokens, completionTokens, cachedTokens, cacheReported) => {
      const id = String(modelId || "").trim().slice(0, MODEL_ID_MAX_LEN) || UNKNOWN_MODEL;
      const dIn = Math.max(0, Math.round(Number(promptTokens) || 0));
      const dOut = Math.max(0, Math.round(Number(completionTokens) || 0));
      if (dIn === 0 && dOut === 0) return false;
      const reported = cacheReported === true;
      const dCached = reported ? Math.max(0, Math.round(Number(cachedTokens) || 0)) : null;
      let row = series.models[id];
      if (!row) {
        row = series.models[id] = {
          promptTokens: 0,
          completionTokens: 0,
          cachedTokens: 0,
          cacheReported: false,
          unreportedPromptTokens: 0,
          lastSeenAt: now,
        };
      }
      if (reported) row.cacheReported = true;
      if (dOut > 0) addTokensTo(row, "completionTokens", dOut);
      if (dIn > 0) {
        addTokensTo(row, "promptTokens", dIn);
        // Sources without a cache split (e.g. Fox-services) leave the prompt
        // cache-unreported, never a measured 0 % hit rate. A source that
        // supplies the measured split credits only its cached subset here.
        if (!reported) addTokensTo(row, "unreportedPromptTokens", dIn);
      }
      if (dCached != null && dCached > 0) addTokensTo(row, "cachedTokens", dCached);
      if (row.cachedTokens > row.promptTokens) {
        addTokensTo(row, "promptTokens", row.cachedTokens - row.promptTokens);
      }
      settleUnreported(row);
      row.lastSeenAt = now;
      series.lastModelId = id;
      return true;
    };

    for (const m of Array.isArray(credit?.models) ? credit.models : []) {
      if (creditModel(m?.modelId, m?.promptTokens, m?.completionTokens, m?.cachedTokens, m?.cacheReported)) changed = true;
    }
    for (const b of Array.isArray(credit?.buckets) ? credit.buckets : []) {
      const dIn = Math.max(0, Math.round(Number(b?.promptTokens) || 0));
      const dOut = Math.max(0, Math.round(Number(b?.completionTokens) || 0));
      if (dIn === 0 && dOut === 0) continue;
      const reported = b?.cacheReported === true;
      const dCached = reported ? Math.max(0, Math.round(Number(b?.cachedTokens) || 0)) : null;
      const modelId = String(b?.modelId || "").trim().slice(0, MODEL_ID_MAX_LEN) || UNKNOWN_MODEL;
      if (b.dayKey) {
        if (!series.daily || typeof series.daily !== "object") series.daily = {};
        creditBucket(series.daily[b.dayKey] || (series.daily[b.dayKey] = {}), modelId, dOut, dIn, dCached, reported);
        changed = true;
      }
      if (b.hourKey) {
        if (!series.hourly || typeof series.hourly !== "object") series.hourly = {};
        creditBucket(series.hourly[b.hourKey] || (series.hourly[b.hourKey] = {}), modelId, dOut, dIn, dCached, reported);
        changed = true;
      }
    }
    if (changed) {
      series.updatedAt = now;
      this._prune();
      this._dirty = true;
      this._scheduleFlush();
    }
    return changed;
  }

  /** Current retention windows (Settings → Retention). */
  retention() {
    return { days: this._retentionDays, hours: this._retentionHours };
  }

  /** Apply new retention windows and prune immediately. */
  setRetention({ days, hours } = {}) {
    this._retentionDays = clampRetentionDays(days, this._retentionDays);
    this._retentionHours = clampRetentionHours(hours, this._retentionHours);
    this._prune();
    this._dirty = true;
    this._scheduleFlush();
    return this.retention();
  }

  /** Count buckets that would be removed under the given windows (no mutation). */
  retentionPreview({ days, hours } = {}) {
    const maxDays = clampRetentionDays(days, this._retentionDays);
    const maxHours = clampRetentionHours(hours, this._retentionHours);
    let dailyKept = 0;
    let dailyRemoved = 0;
    let hourlyKept = 0;
    let hourlyRemoved = 0;
    for (const series of Object.values(this._data.series)) {
      const dayKeys = series.daily && typeof series.daily === "object" ? Object.keys(series.daily).sort() : [];
      dailyKept += Math.min(dayKeys.length, maxDays);
      dailyRemoved += Math.max(0, dayKeys.length - maxDays);
      const hourKeys = series.hourly && typeof series.hourly === "object" ? Object.keys(series.hourly).sort() : [];
      hourlyKept += Math.min(hourKeys.length, maxHours);
      hourlyRemoved += Math.max(0, hourKeys.length - maxHours);
    }
    return { days: maxDays, hours: maxHours, dailyKept, dailyRemoved, hourlyKept, hourlyRemoved };
  }

  _prune() {
    const keys = Object.keys(this._data.series);
    if (keys.length > MAX_SERIES) {
      keys.sort((a, b) => (this._data.series[a].updatedAt || 0) - (this._data.series[b].updatedAt || 0));
      for (const k of keys.slice(0, keys.length - MAX_SERIES)) delete this._data.series[k];
    }
    for (const series of Object.values(this._data.series)) {
      const models = Object.values(series.models);
      if (models.length > MAX_MODELS_PER_SERIES) {
        models.sort((a, b) => (a.lastSeenAt || 0) - (b.lastSeenAt || 0));
        for (const m of models.slice(0, models.length - MAX_MODELS_PER_SERIES)) {
          const modelId = Object.keys(series.models).find((k) => series.models[k] === m);
          if (modelId) delete series.models[modelId];
        }
      }
      // Hourly buckets: keep only the newest retention-hours UTC hour keys.
      if (series.hourly && typeof series.hourly === "object") {
        const hourKeys = Object.keys(series.hourly).sort();
        if (hourKeys.length > this._retentionHours) {
          for (const k of hourKeys.slice(0, hourKeys.length - this._retentionHours)) {
            delete series.hourly[k];
          }
        }
      }
      // Daily buckets: keep only the newest retention-days UTC date keys.
      if (series.daily && typeof series.daily === "object") {
        const dayKeys = Object.keys(series.daily).sort();
        if (dayKeys.length > this._retentionDays) {
          for (const k of dayKeys.slice(0, dayKeys.length - this._retentionDays)) {
            delete series.daily[k];
          }
        }
      }
    }
  }

  /**
   * Read-only public shape for GET /api/llm-token-totals.
   * `range`: "all" (lifetime), an hour-bucket window (today = rolling 24 h /
   * 6h / 1h) or a daily-bucket window (7d / 14d / 30d). Bucket boundaries are
   * UTC, matching the LlmDaily convention. `lastSeenAt` is null for ranged rows.
   * @param {string} [range]
   * @param {number} [nowMs]
   */
  snapshot(range = "all", nowMs = Date.now()) {
    const dayCount = rangeDayCount(range);
    const hourCount = rangeHourCount(range);
    const series = [];
    for (const [key, s] of Object.entries(this._data.series)) {
      const sep = key.lastIndexOf(":");
      if (sep <= 0) continue;
      let models;
      // Legacy rows carry no flag: fall back to "does this endpoint publish a cached counter".
      const endpointReports = s.counters?.cached != null;
      if (hourCount != null) {
        const wanted = new Set();
        const HOUR_MS = 3_600_000;
        const currentHourStart = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
        for (let i = 0; i < hourCount; i++) {
          wanted.add(utcHourKey(currentHourStart - i * HOUR_MS));
        }
        const agg = new Map();
        for (const hourKey of Object.keys(s.hourly || {}).sort().reverse()) {
          if (!wanted.has(hourKey)) continue;
          for (const [modelId, row] of Object.entries(s.hourly[hourKey])) {
            const acc =
              agg.get(modelId) || { promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheReported: false, unreportedPromptTokens: 0 };
            const reported = cacheReportedOf(row, endpointReports);
            acc.promptTokens = addTokens(acc.promptTokens, row.promptTokens || 0);
            acc.completionTokens = addTokens(acc.completionTokens, row.completionTokens || 0);
            acc.cachedTokens = addTokens(acc.cachedTokens, row.cachedTokens || 0);
            acc.unreportedPromptTokens = addTokens(acc.unreportedPromptTokens, unreportedOf(row, reported));
            acc.cacheReported = acc.cacheReported || reported;
            agg.set(modelId, acc);
          }
        }
        models = [...agg.entries()].map(([modelId, row]) => ({
          modelId,
          promptTokens: row.promptTokens,
          completionTokens: row.completionTokens,
          cachedTokens: Math.min(row.cachedTokens, row.promptTokens),
          cacheReported: row.cacheReported,
          unreportedPromptTokens: row.unreportedPromptTokens,
          lastSeenAt: null,
        }));
      } else if (dayCount == null) {
        models = Object.entries(s.models).map(([modelId, row]) => {
          const reported = cacheReportedOf(row, endpointReports);
          return {
            modelId,
            promptTokens: row.promptTokens || 0,
            completionTokens: row.completionTokens || 0,
            cachedTokens: row.cachedTokens || 0,
            cacheReported: reported,
            unreportedPromptTokens: unreportedOf(row, reported),
            lastSeenAt: row.lastSeenAt || 0,
          };
        });
      } else {
        const wanted = new Set();
        for (let i = 0; i < dayCount; i++) wanted.add(utcDateKey(nowMs - i * 86_400_000));
        const agg = new Map();
        for (const dateKey of Object.keys(s.daily || {}).sort().reverse()) {
          if (!wanted.has(dateKey)) continue;
          for (const [modelId, row] of Object.entries(s.daily[dateKey])) {
            const acc =
              agg.get(modelId) || { promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheReported: false, unreportedPromptTokens: 0 };
            const reported = cacheReportedOf(row, endpointReports);
            acc.promptTokens = addTokens(acc.promptTokens, row.promptTokens || 0);
            acc.completionTokens = addTokens(acc.completionTokens, row.completionTokens || 0);
            acc.cachedTokens = addTokens(acc.cachedTokens, row.cachedTokens || 0);
            acc.unreportedPromptTokens = addTokens(acc.unreportedPromptTokens, unreportedOf(row, reported));
            acc.cacheReported = acc.cacheReported || reported;
            agg.set(modelId, acc);
          }
        }
        models = [...agg.entries()].map(([modelId, row]) => ({
          modelId,
          promptTokens: row.promptTokens,
          completionTokens: row.completionTokens,
          cachedTokens: Math.min(row.cachedTokens, row.promptTokens),
          cacheReported: row.cacheReported,
          unreportedPromptTokens: row.unreportedPromptTokens,
          lastSeenAt: null,
        }));
      }
      models = models
        .filter((row) => row.promptTokens > 0 || row.completionTokens > 0)
        .sort(
          (a, b) =>
            b.completionTokens + b.promptTokens - (a.completionTokens + a.promptTokens)
        );
      const totals = models.reduce(
        (acc, row) => ({
          promptTokens: addTokens(acc.promptTokens, row.promptTokens),
          completionTokens: addTokens(acc.completionTokens, row.completionTokens),
          cachedTokens: addTokens(acc.cachedTokens || 0, row.cachedTokens),
          unreportedPromptTokens: addTokens(acc.unreportedPromptTokens, row.unreportedPromptTokens),
        }),
        { promptTokens: 0, completionTokens: 0, cachedTokens: 0, unreportedPromptTokens: 0 }
      );
      series.push({
        sparkId: key.slice(0, sep),
        port: Number(key.slice(sep + 1)),
        ...(s.label ? { label: s.label } : {}),
        ...(s.external ? { external: true } : {}),
        updatedAt: s.updatedAt || null,
        lastModelId: s.lastModelId ?? null,
        totals: { ...totals, cacheReported: models.some((row) => row.cacheReported) },
        models,
      });
    }
    series.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return { range: dayCount == null && hourCount == null ? "all" : range, series };
  }
}

/**
 * Flat rows for the detailed token page: one row per (bucket, spark, port, model).
 * `day` rows are UTC dates ("2026-10-07"), `hour` rows UTC hours ("2026-10-07T14").
 * Only buckets with traffic exist, so absent buckets mean "no tokens".
 */
/**
 * Server-side chart aggregation for GET /api/llm-token-totals/chart: bucketed
 * per-series token totals over a window, so the browser does not need the
 * full retained row set to draw the Tokens chart. Grouping mirrors the
 * frontend: type splits (generated/cached/computed/unreported), or total
 * tokens per model/spark with the tail folded into "__other".
 */
LlmTokenLedger.prototype.chartData = function chartData({ range = "7d", groupBy = "type", startKey = null, endKey = null, nowMs = Date.now(), includeOpenCode = true } = {}) {
  const DAY_MS = 86_400_000;
  const HOUR_MS = 3_600_000;
  const includeOc = includeOpenCode !== false;
  const isExcludedSeries = (sparkId) => !includeOc && sparkId === OPENCODE_USAGE_SOURCE_ID;
  const isCustom = range === "custom";
  const unit = !isCustom && range === "24h" ? "hour" : "day";
  let keys = [];
  if (isCustom) {
    const start = Date.parse(`${startKey}T00:00:00Z`);
    const end = Date.parse(`${endKey}T00:00:00Z`);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      for (let t = start; t <= end && keys.length < 366; t += DAY_MS) keys.push(utcDateKey(t));
    }
  } else if (range === "all") {
    const present = new Set();
    for (const [key, s] of Object.entries(this._data.series)) {
      const sep = key.lastIndexOf(":");
      if (sep > 0 && isExcludedSeries(key.slice(0, sep))) continue;
      for (const k of Object.keys(s.daily || {})) present.add(k);
    }
    keys = [...present].sort().slice(-MAX_DAILY_DAYS);
    if (keys.length === 0) keys = [utcDateKey(nowMs)];
  } else if (unit === "hour") {
    const last = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
    for (let i = 23; i >= 0; i--) keys.push(utcHourKey(last - i * HOUR_MS));
  } else {
    const count = rangeDayCount(range) ?? 7;
    const last = Math.floor(nowMs / DAY_MS) * DAY_MS;
    for (let i = count - 1; i >= 0; i--) keys.push(utcDateKey(last - i * DAY_MS));
  }

  const wanted = new Set(keys);
  const perBucket = new Map(keys.map((k) => [k, new Map()]));
  const sparkLabels = new Map();
  for (const [key, s] of Object.entries(this._data.series)) {
    const sep = key.lastIndexOf(":");
    if (sep <= 0) continue;
    const sparkId = key.slice(0, sep);
    if (isExcludedSeries(sparkId)) continue;
    if (s.label && !sparkLabels.has(sparkId)) sparkLabels.set(sparkId, s.label);
    const buckets = unit === "hour" ? s.hourly || {} : s.daily || {};
    for (const [bucketKey, models] of Object.entries(buckets)) {
      if (!wanted.has(bucketKey)) continue;
      const into = perBucket.get(bucketKey);
      for (const [modelId, r] of Object.entries(models || {})) {
        const generated = Math.max(0, Math.round(Number(r.completionTokens) || 0));
        const prompt = Math.max(0, Math.round(Number(r.promptTokens) || 0));
        const cached = Math.min(prompt, Math.max(0, Math.round(Number(r.cachedTokens) || 0)));
        const unreported = Math.min(Math.max(0, prompt - cached), Math.max(0, Math.round(Number(r.unreportedPromptTokens) || 0)));
        const computed = Math.max(0, prompt - cached - unreported);
        const add = (seriesId, value) => {
          if (value > 0) into.set(seriesId, (into.get(seriesId) || 0) + value);
        };
        if (groupBy === "model") add(modelId, generated + prompt);
        else if (groupBy === "spark") add(sparkId, generated + prompt);
        else {
          add("generated", generated);
          add("cached", cached);
          add("computed", computed);
          add("unreported", unreported);
        }
      }
    }
  }

  const totals = new Map();
  for (const into of perBucket.values()) {
    for (const [id, v] of into) totals.set(id, (totals.get(id) || 0) + v);
  }
  const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  const MAX_SERIES_CHART = 5;
  const fold = groupBy !== "type" && ranked.length > MAX_SERIES_CHART;
  const keep = new Set((fold ? ranked.slice(0, MAX_SERIES_CHART) : ranked).map(([id]) => id));
  const buckets = keys.map((key) => {
    const into = perBucket.get(key);
    const values = {};
    let total = 0;
    for (const [id, v] of into) {
      total += v;
      if (keep.has(id)) values[id] = v;
      else values.__other = (values.__other || 0) + v;
    }
    return { key, total, values };
  });
  const series = (fold ? ranked.slice(0, MAX_SERIES_CHART) : ranked).map(([id, total]) => ({
    id,
    label: groupBy === "spark" ? sparkLabels.get(id) || id : id,
    total,
  }));
  if (fold) {
    const otherTotal = ranked.slice(MAX_SERIES_CHART).reduce((sum, [, v]) => sum + v, 0);
    if (otherTotal > 0) series.push({ id: "__other", label: "__other", total: otherTotal });
  }
  return { generatedAt: nowMs, range, groupBy, unit, includeOpenCode: includeOc, buckets, series };
};

LlmTokenLedger.prototype.history = function history(nowMs = Date.now()) {
  const day = [];
  const hour = [];
  let firstDay = null;
  let firstHour = null;
  for (const [key, s] of Object.entries(this._data.series)) {
    const sep = key.lastIndexOf(":");
    if (sep <= 0) continue;
    const sparkId = key.slice(0, sep);
    const port = Number(key.slice(sep + 1));
    const endpointReports = s.counters?.cached != null;
    const collect = (buckets, into) => {
      for (const [t, models] of Object.entries(buckets || {})) {
        for (const [modelId, r] of Object.entries(models)) {
          if (!(r.promptTokens > 0 || r.completionTokens > 0)) continue;
          into.push({
            t,
            sparkId,
            port,
            modelId,
            promptTokens: r.promptTokens || 0,
            completionTokens: r.completionTokens || 0,
            cachedTokens: Math.min(r.cachedTokens || 0, r.promptTokens || 0),
            cacheReported: cacheReportedOf(r, endpointReports),
            unreportedPromptTokens: unreportedOf(r, cacheReportedOf(r, endpointReports)),
          });
        }
      }
    };
    collect(s.daily, day);
    collect(s.hourly, hour);
  }
  day.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  hour.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  firstDay = day.length ? day[0].t : null;
  firstHour = hour.length ? hour[0].t : null;
  return {
    generatedAt: nowMs,
    retention: this.retention(),
    firstDay,
    firstHour,
    day,
    hour,
  };
};

export const llmTokenLedger = new LlmTokenLedger();
