/**
 * FoxServicesTokens — imports token usage from a Fox-services gateway
 * (http://<host>:8210) into the llm-token-totals ledger.
 *
 * Local-only module. Fox-services records every proxied LLM request in its
 * `llm_usage` table and exposes it over HTTP:
 *   - GET /api/stats/analytics?hours=0        lifetime prompt/completion totals
 *                                             + per-model split for the top models
 *   - GET /api/stats/by-model?hours=0         lifetime total tokens for every model
 *   - GET /api/stats/timeseries?hours=…       daily / hourly total-token buckets
 *   - GET /api/usage/history?limit=N          newest per-request rows (id cursor)
 *
 * The ledger's engine series are diffed cumulative counters. Fox-services is
 * request-logged instead, so this module:
 *   1. Backfills lifetime per-model prompt/completion (exact split for the top
 *      models analytics returns; proportional split of the remainder) and the
 *      daily/hourly buckets (bucket totals from timeseries, distributed across
 *      models by their lifetime shares and split by each model's prompt ratio).
 *   2. Polls the newest usage row's id; when it moves, fetches only rows newer
 *      than the saved cursor and credits their exact prompt/completion by model
 *      and by their timestamp's UTC day/hour buckets.
 *
 * The cursor lives in config/fox-services-tokens.json (gitignored). If the
 * gateway's DB is reset (newest id moves backwards) the imported series is
 * cleared and re-backfilled.
 *
 * Per-request rows are also retained (in memory, capped per gateway) for the
 * Token Totals page's request list, reduced to a strict field whitelist by
 * sanitizeUsageRow: prompt text, proof payloads, hashes and client IPs the
 * gateway reports never enter FoX Dash.
 */
import fs from "fs";
import { atomicWrite } from "../util/atomicWrite.js";
import { addTokens } from "../../src/shared/tokenFormat.js";
import { FOX_SERVICES_TOKENS_JSON_PATH } from "../config.js";

export const FOX_SERVICES_DEFAULT_PORT = 8210;
export const FOX_SERVICES_POLL_INTERVAL_MS = 30_000;
const FETCH_TIMEOUT_MS = 15_000;
const INITIAL_PAGE = 200;
const MAX_INCREMENTAL_ROWS = 20_000;
const ERROR_LOG_INTERVAL_MS = 5 * 60_000;
const STATE_VERSION = 1;
const MODEL_ID_MAX_LEN = 200;
/** Sanitized per-request rows kept per gateway for the request list. */
export const REQUESTS_PER_SOURCE = 1000;
const REQUESTS_SEED_LIMIT = 200;
const REQUESTS_MAX_LIMIT = 2000;

function finiteNonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function utcDateKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function utcHourKey(ms) {
  return new Date(ms).toISOString().slice(0, 13);
}

/**
 * Parse FOXDASH_FOX_SERVICES_URLS (comma-separated HTTP URLs) into source
 * records. Invalid URLs are ignored; duplicates collapse. The ledger series is
 * keyed `fox-services@<host>` with the URL's port, so two gateways on the same
 * host stay distinct.
 *
 * @param {string} raw
 * @returns {Array<{ url: string, sourceId: string, port: number, label: string }>}
 */
export function parseFoxServicesUrls(raw) {
  const out = [];
  const seenUrls = new Set();
  const seenIds = new Set();
  for (const part of String(raw || "").split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    let url;
    try {
      url = new URL(trimmed);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    url.hash = "";
    url.search = "";
    const base = url.toString().replace(/\/+$/, "");
    if (seenUrls.has(base)) continue;
    seenUrls.add(base);
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const host = url.hostname;
    let sourceId = `fox-services@${host}`;
    if (seenIds.has(sourceId)) sourceId = `fox-services@${host}:${port}`;
    let suffix = 2;
    const baseId = sourceId;
    while (seenIds.has(sourceId)) sourceId = `${baseId}-${suffix++}`;
    seenIds.add(sourceId);
    out.push({ url: base, sourceId, port, host, label: `Fox-services (${url.host})` });
  }
  return out;
}

/**
 * Split `total` into non-negative integers proportional to `weights` using
 * largest-remainder rounding, so the parts always sum exactly to `total`.
 *
 * @param {number} total
 * @param {number[]} weights
 * @returns {number[]}
 */
export function allocateProportionally(total, weights) {
  const n = weights.length;
  const out = new Array(n).fill(0);
  const t = Math.max(0, Math.round(Number(total) || 0));
  const clean = weights.map((w) => Math.max(0, Number(w) || 0));
  const sum = clean.reduce((a, b) => a + b, 0);
  if (t === 0 || sum <= 0 || n === 0) return out;
  const raws = clean.map((w) => t * (w / sum));
  let assigned = 0;
  for (let i = 0; i < n; i++) {
    out[i] = Math.floor(raws[i]);
    assigned += out[i];
  }
  let remaining = t - assigned;
  if (remaining > 0) {
    const order = raws
      .map((r, i) => ({ i, frac: r - Math.floor(r) }))
      .sort((a, b) => b.frac - a.frac || a.i - b.i);
    for (let k = 0; k < remaining; k++) out[order[k % n].i]++;
  }
  return out;
}

/**
 * Turn Fox-services aggregates into ledger credit payloads for the one-time
 * backfill. Lifetime `models` are exact for the models in analytics' top split
 * and proportional for the rest; `buckets` place the timeseries totals into
 * each UTC day/hour, distributed by lifetime model share.
 *
 * @param {{ analytics?: any, byModel?: any, dailyPoints?: any, hourlyPoints?: any }} input
 */
export function buildExternalBackfill({ analytics, byModel, dailyPoints, hourlyPoints } = {}) {
  const totals = analytics?.totals || {};
  const globalPrompt = finiteNonNegInt(totals.prompt_tokens);
  const globalCompletion = finiteNonNegInt(totals.completion_tokens);
  const splitRows = Array.isArray(analytics?.token_split_by_model) ? analytics.token_split_by_model : [];
  const byModelRows = Array.isArray(byModel?.by_model) ? byModel.by_model : [];

  /** @type {Map<string, { total: number, prompt: number|null, completion: number|null }>} */
  const modelTotals = new Map();
  for (const row of byModelRows) {
    const modelId = String(row?.model || "").trim().slice(0, MODEL_ID_MAX_LEN);
    const total = finiteNonNegInt(row?.tokens);
    if (!modelId || total <= 0) continue;
    modelTotals.set(modelId, { total, prompt: null, completion: null });
  }
  for (const row of splitRows) {
    const modelId = String(row?.model || "").trim().slice(0, MODEL_ID_MAX_LEN);
    if (!modelId) continue;
    const prompt = finiteNonNegInt(row?.prompt);
    const completion = finiteNonNegInt(row?.completion);
    if (prompt + completion === 0) continue;
    const prev = modelTotals.get(modelId);
    modelTotals.set(modelId, { total: prev?.total || prompt + completion, prompt, completion });
  }

  const models = [];
  const shares = new Map();
  let splitPrompt = 0;
  let splitCompletion = 0;
  for (const [modelId, entry] of modelTotals) {
    if (entry.prompt == null) continue;
    const total = entry.prompt + entry.completion;
    if (total <= 0) continue;
    models.push({ modelId, promptTokens: entry.prompt, completionTokens: entry.completion });
    shares.set(modelId, total);
    splitPrompt = addTokens(splitPrompt, entry.prompt);
    splitCompletion = addTokens(splitCompletion, entry.completion);
  }

  const rest = [...modelTotals.entries()].filter(([, entry]) => entry.prompt == null && entry.total > 0);
  const remainPrompt = Math.max(0, globalPrompt - splitPrompt);
  const remainCompletion = Math.max(0, globalCompletion - splitCompletion);
  if (rest.length > 0) {
    const weights = rest.map(([, entry]) => entry.total);
    const promptAlloc = allocateProportionally(remainPrompt, weights);
    const completionAlloc = allocateProportionally(remainCompletion, weights);
    rest.forEach(([modelId], i) => {
      const promptTokens = promptAlloc[i];
      const completionTokens = completionAlloc[i];
      if (promptTokens + completionTokens <= 0) return;
      models.push({ modelId, promptTokens, completionTokens });
      shares.set(modelId, promptTokens + completionTokens);
    });
  } else if (remainPrompt > 0 || remainCompletion > 0) {
    // The top split did not cover the whole lifetime total: keep the global
    // prompt/completion totals intact by assigning the gap to the largest model.
    let largest = null;
    for (const m of models) {
      if (!largest || m.promptTokens + m.completionTokens > largest.promptTokens + largest.completionTokens) {
        largest = m;
      }
    }
    if (largest) {
      largest.promptTokens += remainPrompt;
      largest.completionTokens += remainCompletion;
      shares.set(largest.modelId, largest.promptTokens + largest.completionTokens);
    }
  }

  const modelIds = [...shares.keys()];
  const weights = modelIds.map((id) => shares.get(id));
  const promptRatio = new Map(
    models.map((m) => {
      const total = m.promptTokens + m.completionTokens;
      return [m.modelId, total > 0 ? m.promptTokens / total : 0];
    })
  );

  const buckets = [];
  const addPoints = (points, kind) => {
    if (!Array.isArray(points) || modelIds.length === 0) return;
    for (const point of points) {
      const tokens = finiteNonNegInt(point?.tokens);
      const ts = Number(point?.ts);
      if (tokens <= 0 || !Number.isFinite(ts) || ts <= 0) continue;
      const ms = ts * 1000;
      const dayKey = kind === "day" ? utcDateKey(ms) : undefined;
      const hourKey = kind === "hour" ? utcHourKey(ms) : undefined;
      const alloc = allocateProportionally(tokens, weights);
      modelIds.forEach((modelId, i) => {
        const t = alloc[i];
        if (t <= 0) return;
        const promptTokens = Math.round(t * (promptRatio.get(modelId) || 0));
        const completionTokens = t - promptTokens;
        buckets.push({
          ...(dayKey ? { dayKey } : {}),
          ...(hourKey ? { hourKey } : {}),
          modelId,
          promptTokens,
          completionTokens,
        });
      });
    }
  };
  addPoints(dailyPoints, "day");
  addPoints(hourlyPoints, "hour");

  return { models, buckets };
}

/**
 * Aggregate freshly fetched usage rows into ledger credits. Rows with zero
 * tokens still advance `maxId` so the cursor never stalls on failed requests.
 *
 * @param {Array<Record<string, any>>} rows
 */
export function rowsToCredits(rows) {
  const models = new Map();
  const buckets = new Map();
  let maxId = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = Number(row?.id);
    if (Number.isFinite(id) && (maxId == null || id > maxId)) maxId = id;
    const promptTokens = finiteNonNegInt(row?.prompt_tokens);
    const completionTokens = finiteNonNegInt(row?.completion_tokens);
    if (promptTokens === 0 && completionTokens === 0) continue;
    const modelId = String(row?.model || "").trim().slice(0, MODEL_ID_MAX_LEN) || "unknown";
    const ts = Number(row?.ts);
    const ms = Number.isFinite(ts) && ts > 0 ? ts * 1000 : Date.now();
    const dayKey = utcDateKey(ms);
    const hourKey = utcHourKey(ms);
    const modelKey = modelId;
    const m = models.get(modelKey) || { modelId, promptTokens: 0, completionTokens: 0 };
    m.promptTokens = addTokens(m.promptTokens, promptTokens);
    m.completionTokens = addTokens(m.completionTokens, completionTokens);
    models.set(modelKey, m);
    const bucketKey = `${modelId}\u0000${dayKey}\u0000${hourKey}`;
    const b =
      buckets.get(bucketKey) || { modelId, dayKey, hourKey, promptTokens: 0, completionTokens: 0 };
    b.promptTokens = addTokens(b.promptTokens, promptTokens);
    b.completionTokens = addTokens(b.completionTokens, completionTokens);
    buckets.set(bucketKey, b);
  }
  return { models: [...models.values()], buckets: [...buckets.values()], maxId };
}

function shortText(value, max) {
  const s = typeof value === "string" ? value.trim() : "";
  return s ? s.slice(0, max) : null;
}

/**
 * Reduce one gateway usage row to the fields the request list may show.
 * Strict whitelist: the row's `prompt`, `proof_json`, hashes and `client_ip`
 * are dropped here and never retained. The serving node comes from the row's
 * `node_id`, falling back to the mesh id inside `proof_json` (the column is
 * unpopulated by current gateways; the proof payload carries it).
 *
 * @param {any} row
 * @param {{sourceId: string, label: string, host?: string}} src
 * @returns {object | null}
 */
export function sanitizeUsageRow(row, src) {
  if (!row || typeof row !== "object") return null;
  const id = Number(row.id);
  if (!Number.isFinite(id)) return null;
  const tsSec = Number(row.ts);
  let servingNodeId = shortText(row.node_id, 120);
  if (!servingNodeId && typeof row.proof_json === "string" && row.proof_json) {
    try {
      servingNodeId = shortText(JSON.parse(row.proof_json)?.node_id, 120);
    } catch {
      /* malformed proof payload: serving node stays unknown */
    }
  }
  const promptTokens = finiteNonNegInt(row.prompt_tokens);
  const completionTokens = finiteNonNegInt(row.completion_tokens);
  return {
    id,
    ts: Number.isFinite(tsSec) && tsSec > 0 ? Math.round(tsSec * 1000) : 0,
    gateway: src.sourceId,
    gatewayLabel: src.label,
    host: src.host || null,
    servingNodeId,
    service: shortText(row.service, 120),
    model: shortText(row.model, MODEL_ID_MAX_LEN),
    originalModel: shortText(row.original_model, MODEL_ID_MAX_LEN),
    promptTokens,
    completionTokens,
    totalTokens: finiteNonNegInt(row.total_tokens) || promptTokens + completionTokens,
    durationMs: finiteNonNegInt(row.duration_ms),
    queueMs: finiteNonNegInt(row.queue_ms),
    status: shortText(row.status, 60),
    failReason: shortText(row.fail_reason, 200),
    routeReason: shortText(row.route_reason, 200),
    requestor: shortText(row.requestor, 60),
    queryType: shortText(row.query_type, 60),
    requestId: shortText(row.request_id, 80),
    userAgent: shortText(row.user_agent, 200),
    piiTotal: finiteNonNegInt(row.pii_total),
  };
}

export class FoxServicesTokenSource {
  /**
   * @param {{ urls?: string, statePath?: string, ledger: any, fetchImpl?: typeof fetch, now?: () => number, timeoutMs?: number, logError?: (message: string) => void }} opts
   */
  constructor({
    urls = "",
    statePath = FOX_SERVICES_TOKENS_JSON_PATH,
    ledger,
    fetchImpl = globalThis.fetch,
    now = Date.now,
    timeoutMs = FETCH_TIMEOUT_MS,
    logError = console.error,
  }) {
    this.sources = parseFoxServicesUrls(urls);
    this.statePath = statePath;
    this.ledger = ledger;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.logError = logError;
    this.state = this._loadState();
    /** @type {Map<string, Map<number, object>>} sourceId -> sanitized rows by id */
    this.requestsBySource = new Map();
    this._inflight = false;
    this._lastErrorAt = new Map();
    /** url → { lastPollAt, lastSuccessAt, lastError } for /api/data-sources. */
    this._pollStatus = new Map();
  }

  _loadState() {
    try {
      if (this.statePath && fs.existsSync(this.statePath)) {
        const raw = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
        if (raw && typeof raw === "object" && raw.sources && typeof raw.sources === "object") {
          return { version: STATE_VERSION, sources: raw.sources };
        }
      }
    } catch {
      // Corrupt or unreadable state: re-initialise (backfill) from the gateway.
    }
    return { version: STATE_VERSION, sources: {} };
  }

  _saveState() {
    if (!this.statePath) return;
    try {
      atomicWrite(this.statePath, JSON.stringify(this.state));
    } catch (err) {
      this._log(`state write failed: ${err?.message || err}`);
    }
  }

  /** Retain sanitized copies of `rows` for `src`, evicting oldest ids past the cap. */
  _retainRows(src, rows) {
    if (!Array.isArray(rows) || rows.length === 0) return;
    let byId = this.requestsBySource.get(src.sourceId);
    if (!byId) {
      byId = new Map();
      this.requestsBySource.set(src.sourceId, byId);
    }
    for (const row of rows) {
      const clean = sanitizeUsageRow(row, src);
      if (clean) byId.set(clean.id, clean);
    }
    if (byId.size > REQUESTS_PER_SOURCE) {
      const excess = [...byId.keys()].sort((a, b) => a - b).slice(0, byId.size - REQUESTS_PER_SOURCE);
      for (const id of excess) byId.delete(id);
    }
  }

  /**
   * Merged sanitized request rows, newest first. `gateway` filters to one
   * sourceId (the capturing/serving gateway); unknown values match nothing.
   */
  recentRequests({ gateway, limit } = {}) {
    const gateways = this.sources.map((s) => ({
      sourceId: s.sourceId,
      label: s.label,
      host: s.host || null,
      port: s.port,
    }));
    const cap = Math.min(
      REQUESTS_MAX_LIMIT,
      Math.max(1, Math.round(Number(limit)) || REQUESTS_PER_SOURCE)
    );
    const rows = [];
    for (const [sourceId, byId] of this.requestsBySource) {
      if (gateway && sourceId !== gateway) continue;
      rows.push(...byId.values());
    }
    rows.sort((a, b) => b.ts - a.ts || b.id - a.id);
    return { enabled: this.sources.length > 0, gateways, requests: rows.slice(0, cap) };
  }

  _log(message) {
    try {
      this.logError(`[fox-services-tokens] ${message}`);
    } catch {
      /* logging must never break polling */
    }
  }

  _logErrorFor(url, err) {
    const now = this.now();
    const last = this._lastErrorAt.get(url) || 0;
    if (now - last < ERROR_LOG_INTERVAL_MS) return;
    this._lastErrorAt.set(url, now);
    this._log(`${url}: ${err?.message || err}`);
  }

  async _fetchJson(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const res = await this.fetchImpl(url, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      if (!res || !res.ok) {
        throw new Error(`HTTP ${res?.status ?? "error"}`);
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  /** Seed the request ring from the newest page when it is empty (e.g. after a restart). */
  async _seedRequestsIfEmpty(src) {
    const byId = this.requestsBySource.get(src.sourceId);
    if (byId && byId.size > 0) return;
    try {
      const seed = await this._fetchJson(`${src.url}/api/usage/history?limit=${REQUESTS_SEED_LIMIT}`);
      this._retainRows(src, seed?.usage);
    } catch { /* best-effort: the next poll retries */ }
  }

  /** Poll every configured gateway once. Never throws; per-source errors are logged. */
  async poll() {
    if (this._inflight) return false;
    this._inflight = true;
    let changed = false;
    try {
      for (const src of this.sources) {
        const status = this._pollStatus.get(src.url) || { lastPollAt: null, lastSuccessAt: null, lastError: null };
        status.lastPollAt = this.now();
        this._pollStatus.set(src.url, status);
        try {
          if (await this._pollSource(src)) changed = true;
          status.lastSuccessAt = this.now();
          status.lastError = null;
          this._lastErrorAt.delete(src.url);
        } catch (err) {
          status.lastError = { message: String(err?.message || err), at: this.now() };
          this._logErrorFor(src.url, err);
        }
      }
      return changed;
    } finally {
      this._inflight = false;
    }
  }

  /** Per-gateway status for /api/data-sources: cursor + last poll outcome. */
  status() {
    return this.sources.map((src) => {
      const st = this._pollStatus.get(src.url);
      const saved = this.state.sources[src.url];
      const cursor = Number(saved?.lastId);
      return {
        sourceId: src.sourceId,
        label: src.label,
        port: src.port,
        cursor: Number.isFinite(cursor) ? cursor : null,
        lastPollAt: st?.lastPollAt ?? null,
        lastSuccessAt: st?.lastSuccessAt ?? null,
        lastError: st?.lastError ? { ...st.lastError } : null,
      };
    });
  }

  /** Forget every imported series + cursor for these gateways (next poll re-imports). */
  clear() {
    let cleared = 0;
    for (const src of this.sources) {
      try {
        this.ledger.reset({ sparkId: src.sourceId });
        cleared += 1;
      } catch {
        /* keep clearing the remaining gateways */
      }
      delete this.state.sources[src.url];
      const st = this._pollStatus.get(src.url);
      if (st) st.lastError = null;
    }
    this._saveState();
    return cleared;
  }

  /** Whether the ledger still holds credited history for this source. */
  _ledgerHasSource(sourceId) {
    try {
      const snap = this.ledger.snapshot("all", this.now());
      const series = (snap?.series || []).find((s) => s.sparkId === sourceId);
      if (!series || !(series.models || []).length) return false;
      const day = this.ledger.history(this.now())?.day || [];
      return day.some((r) => r.sparkId === sourceId);
    } catch {
      return true; // on doubt, do not re-initialise (would double-credit)
    }
  }

  async _pollSource(src) {
    const state = this.state.sources[src.url];
    const latestResp = await this._fetchJson(`${src.url}/api/usage/history?limit=1`);
    const latestRows = Array.isArray(latestResp?.usage) ? latestResp.usage : [];
    const latestId = Number(latestRows[0]?.id);

    if (!state || !Number.isFinite(Number(state.lastId))) {
      return this._initialise(src);
    }
    if (!Number.isFinite(latestId) || latestId <= 0) return false;
    await this._seedRequestsIfEmpty(src);
    if (latestId < Number(state.lastId)) {
      // The gateway's DB was reset or replaced: clear this source and re-import.
      this.ledger.reset({ sparkId: src.sourceId });
      delete this.state.sources[src.url];
      this._saveState();
      return this._initialise(src);
    }
    if (latestId === Number(state.lastId)) {
      // Ledger/cursor divergence: the cursor persisted but the ledger lost
      // this source's series (file recreated or restored from an older
      // backup). Incremental polling would never refill the gap, so heal
      // by re-initialising from the gateway aggregates once.
      if (Number(state.lastId) > 0 && !this._ledgerHasSource(src.sourceId)) {
        return this._initialise(src);
      }
      return false;
    }

    let limit = INITIAL_PAGE;
    let rows = [];
    while (true) {
      const resp = await this._fetchJson(`${src.url}/api/usage/history?limit=${limit}`);
      rows = Array.isArray(resp?.usage) ? resp.usage : [];
      const fresh = rows.filter((r) => Number(r?.id) > Number(state.lastId));
      if (fresh.length === 0) return false;
      if (rows.length < limit || fresh.length < rows.length) break;
      if (limit >= MAX_INCREMENTAL_ROWS) {
        // More new rows than we can page without an offset: rebuild from aggregates.
        this.ledger.reset({ sparkId: src.sourceId });
        delete this.state.sources[src.url];
        this._saveState();
        return this._initialise(src);
      }
      limit = Math.min(limit * 2, MAX_INCREMENTAL_ROWS);
    }

    const fresh = rows.filter((r) => Number(r?.id) > Number(state.lastId));
    if (fresh.length === 0) return false;
    const credits = rowsToCredits(fresh);
    this._retainRows(src, fresh);
    const changed = this.ledger.creditExternal(src.sourceId, src.port, {
      label: src.label,
      models: credits.models,
      buckets: credits.buckets,
      now: this.now(),
    });
    const newest =
      credits.maxId != null ? Math.max(latestId, credits.maxId) : latestId;
    state.lastId = newest;
    this._saveState();
    return changed;
  }

  async _initialise(src) {
    const [analytics, byModel, daily, hourly] = await Promise.all([
      this._fetchJson(`${src.url}/api/stats/analytics?hours=0`).catch(() => null),
      this._fetchJson(`${src.url}/api/stats/by-model?hours=0`).catch(() => null),
      this._fetchJson(
        `${src.url}/api/stats/timeseries?hours=876000&bucket_minutes=1440`
      ).catch(() => null),
      this._fetchJson(`${src.url}/api/stats/timeseries?hours=72&bucket_minutes=60`).catch(
        () => null
      ),
    ]);
    if (!analytics && !byModel) {
      // Gateway reachable at /health but its stats endpoints failed; retry later.
      return false;
    }
    const latestResp = await this._fetchJson(`${src.url}/api/usage/history?limit=1`);
    const latestRows = Array.isArray(latestResp?.usage) ? latestResp.usage : [];
    const latestId = Number(latestRows[0]?.id);
    const plan = buildExternalBackfill({
      analytics,
      byModel,
      dailyPoints: daily?.series,
      hourlyPoints: hourly?.series,
    });
    const changed = this.ledger.creditExternal(src.sourceId, src.port, {
      label: src.label,
      models: plan.models,
      buckets: plan.buckets,
      now: this.now(),
    });
    // Seed the request list with the newest page; best-effort only.
    this.requestsBySource.delete(src.sourceId);
    try {
      const seed = await this._fetchJson(`${src.url}/api/usage/history?limit=${REQUESTS_SEED_LIMIT}`);
      this._retainRows(src, seed?.usage);
    } catch { /* request list stays empty until the next incremental poll */ }
    this.state.sources[src.url] = {
      sourceId: src.sourceId,
      port: src.port,
      lastId: Number.isFinite(latestId) && latestId > 0 ? latestId : 0,
    };
    this._saveState();
    return changed;
  }
}

/**
 * Lifecycle wrapper mirroring the other runtimes: a periodic poll plus a
 * clean stop. When no URLs are configured `start()` does nothing (the feature
 * is opt-in, so default installs never make outbound requests).
 */
export function createFoxServicesTokenRuntime({
  ledger,
  urls = process.env.FOXDASH_FOX_SERVICES_URLS,
  statePath = FOX_SERVICES_TOKENS_JSON_PATH,
  fetchImpl,
  now,
  timeoutMs,
  pollIntervalMs = FOX_SERVICES_POLL_INTERVAL_MS,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  logError = console.error,
} = {}) {
  const source = new FoxServicesTokenSource({
    urls,
    statePath,
    ledger,
    fetchImpl,
    now,
    timeoutMs,
    logError,
  });
  let started = false;
  let stopped = false;
  let timer = null;

  const tick = () => {
    if (stopped) return;
    source
      .poll()
      .catch((err) => logError("[fox-services-tokens] poll failed:", err));
  };

  return {
    source,
    start() {
      if (started || stopped) return false;
      started = true;
      if (source.sources.length === 0) return false;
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
          logError("[fox-services-tokens] timer shutdown error:", err);
        }
        timer = null;
      }
      return true;
    },
    poll: () => source.poll(),
  };
}
