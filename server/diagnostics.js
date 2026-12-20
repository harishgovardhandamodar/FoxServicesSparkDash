/**
 * Self-check snapshot for the Diagnostics page: process/event-loop health,
 * per-collector poll status (via each monitor's diagnostics()), and the
 * on-disk state files with their sizes. Read-only; file entries expose only
 * the basename, never host paths.
 */
import fs from "node:fs";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import {
  ALERTS_JSON_PATH,
  FLEET_ENERGY_JSON_PATH,
  FLEET_ENERGY_MONTHLY_JSON_PATH,
  FOX_SERVICES_TOKENS_JSON_PATH,
  GPU_MEMORY_JSON_PATH,
  LLM_DAILY_JSON_PATH,
  LLM_TOKEN_JSON_PATH,
  METRICS_HISTORY_JSON_PATH,
  MODEL_PRICES_JSON_PATH,
  OPENCODE_USAGE_TOKENS_JSON_PATH,
  SPARKS_JSON_PATH,
  SPARKS_SECRETS_PATH,
  STORAGE_SCANS_JSON_PATH,
} from "./config.js";
import { SETTINGS_PATH } from "./settings.js";
import { recentWriteFailures } from "./util/atomicWrite.js";

const roundMs = (ns) => (Number.isFinite(ns) ? Math.round((ns / 1e6) * 10) / 10 : null);

/**
 * Event-loop lag histogram since the last snapshot. Calling snapshot() resets
 * the histogram, so each Diagnostics read describes the window since the
 * previous read (or process start for the first one).
 */
export function createEventLoopLagMonitor() {
  let histogram = null;
  try {
    histogram = monitorEventLoopDelay({ resolution: 20 });
    histogram.enable();
  } catch {
    histogram = null;
  }
  return {
    snapshot(reset = true) {
      if (!histogram) return null;
      let out;
      try {
        out = {
          meanMs: roundMs(histogram.mean),
          p50Ms: roundMs(histogram.percentile(50)),
          p99Ms: roundMs(histogram.percentile(99)),
          maxMs: roundMs(histogram.max),
        };
      } catch {
        return null;
      }
      if (reset) {
        try {
          histogram.reset();
        } catch {
          /* a reset failure must not fail the diagnostics read */
        }
      }
      return out;
    },
    stop() {
      try {
        histogram?.disable();
      } catch {
        /* ignore */
      }
    },
  };
}

/** The state files worth surfacing on the self-check page, by stable label. */
export function defaultStateFileEntries() {
  return [
    { label: "sparks", path: SPARKS_JSON_PATH },
    { label: "settings", path: SETTINGS_PATH },
    { label: "secrets", path: SPARKS_SECRETS_PATH },
    { label: "gpuMemory", path: GPU_MEMORY_JSON_PATH },
    { label: "storageScans", path: STORAGE_SCANS_JSON_PATH },
    { label: "llmDaily", path: LLM_DAILY_JSON_PATH },
    { label: "tokenTotals", path: LLM_TOKEN_JSON_PATH },
    { label: "foxServicesTokens", path: FOX_SERVICES_TOKENS_JSON_PATH },
    { label: "openCodeTokens", path: OPENCODE_USAGE_TOKENS_JSON_PATH },
    { label: "fleetEnergy", path: FLEET_ENERGY_JSON_PATH },
    { label: "fleetEnergyMonthly", path: FLEET_ENERGY_MONTHLY_JSON_PATH },
    { label: "metricsHistory", path: METRICS_HISTORY_JSON_PATH },
    { label: "alerts", path: ALERTS_JSON_PATH },
    { label: "modelPrices", path: MODEL_PRICES_JSON_PATH },
  ];
}

/** Stat each state file; a missing/unreadable file is reported, never thrown. */
export function collectStateFiles(entries) {
  return entries.map(({ label, path: filePath }) => {
    let stat = null;
    try {
      stat = fs.statSync(filePath);
    } catch {
      stat = null;
    }
    return {
      label,
      name: path.basename(filePath),
      exists: Boolean(stat && stat.isFile()),
      bytes: stat && stat.isFile() ? stat.size : null,
      modifiedAt: stat && stat.isFile() ? Math.round(stat.mtimeMs) : null,
    };
  });
}

export function buildDiagnostics({
  version,
  monitors = [],
  stateFiles = defaultStateFileEntries(),
  writeFailures = recentWriteFailures(),
  eventLoopLag = null,
  now = Date.now(),
  uptimeSeconds = process.uptime(),
  memory = process.memoryUsage(),
  nodeVersion = process.version,
  platform = process.platform,
  arch = process.arch,
  pid = process.pid,
} = {}) {
  const files = collectStateFiles(stateFiles);
  return {
    generatedAt: now,
    version: version ?? null,
    process: {
      pid,
      uptimeSeconds: Math.round(uptimeSeconds),
      nodeVersion,
      platform,
      arch,
      memory: {
        rssBytes: memory.rss ?? null,
        heapUsedBytes: memory.heapUsed ?? null,
        heapTotalBytes: memory.heapTotal ?? null,
      },
    },
    eventLoop: eventLoopLag ? eventLoopLag.snapshot() : null,
    collectors: monitors.map((monitor) => monitor.diagnostics()),
    stateFiles: files,
    stateTotalBytes: files.reduce((sum, f) => sum + (f.bytes ?? 0), 0),
    writeFailures,
  };
}

/** Mount GET /api/diagnostics; `monitors` is the live sparkId → monitor map. */
export function registerDiagnosticsRoute(app, { monitors, version, stateFiles } = {}) {
  const eventLoopLag = createEventLoopLagMonitor();
  app.get("/api/diagnostics", (_req, res) => {
    res.json(
      buildDiagnostics({
        version,
        monitors: [...monitors.values()],
        stateFiles: stateFiles ?? defaultStateFileEntries(),
        eventLoopLag,
      })
    );
  });
  return eventLoopLag;
}
