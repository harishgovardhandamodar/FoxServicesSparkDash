/**
 * LlmTokenRuntime — glue that connects the token ledger to the running
 * server without coupling it to SparkMonitor internals.
 *
 * Local-only module (like server/energy/FleetEnergyRuntime.js): index.js only
 * needs createLlmTokenRuntime() + registerLlmTokenTotalsRoute().
 */
import { extractTokenObservations, normalizeLlmTokenRange } from "./LlmTokenLedger.js";

/** Ledger sampling cadence. Independent of the probe poll interval on purpose. */
const TOKEN_SAMPLE_INTERVAL_MS = 15_000;

/** Convenience re-export so index.js needs a single import for the whole feature. */
export { llmTokenLedger } from "./LlmTokenLedger.js";

/**
 * Build the read-only Express handler for GET /api/llm-token-totals.
 * Optional `?range=` (all | today | 7d | 14d | 30d); invalid values fall back to all.
 * @param {import("./LlmTokenLedger.js").LlmTokenLedger} ledger
 */
export function createLlmTokenTotalsHandler(ledger) {
  return (req, res) =>
    res.json(ledger.snapshot(normalizeLlmTokenRange(req?.query?.range)));
}

/** Register the read-only token-totals endpoints (lifetime/range totals + the detailed history). */
export function registerLlmTokenTotalsRoute(app, ledger, foxServicesSourceOrOptions = null) {
  // Third argument: the Fox-services source (main) or an options object
  // ({ now } for the chart endpoint's clock; { foxServicesSource, now } works too).
  const opts =
    foxServicesSourceOrOptions && typeof foxServicesSourceOrOptions === "object" ? foxServicesSourceOrOptions : {};
  const foxServicesSource =
    typeof opts.recentRequests === "function" ? opts : (opts.foxServicesSource ?? null);
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  app.get("/api/llm-token-totals/history", (_req, res) => res.json(ledger.history()));
  // Sanitized per-request rows captured by the Fox-services gateways (no prompt
  // text — see sanitizeUsageRow). Optional ?node=<gateway sourceId>&limit=.
  app.get("/api/llm-requests", (req, res) => {
    if (!foxServicesSource) return res.json({ enabled: false, gateways: [], requests: [] });
    const gateway = typeof req.query?.node === "string" && req.query.node ? req.query.node : undefined;
    res.json(foxServicesSource.recentRequests({ gateway, limit: req.query?.limit }));
  });
  app.get("/api/llm-token-totals/chart", (req, res) => {
    const range = String(req.query.range || "7d");
    const groupBy = ["type", "model", "spark"].includes(String(req.query.groupBy)) ? String(req.query.groupBy) : "type";
    res.json(
      ledger.chartData({
        range,
        groupBy,
        startKey: typeof req.query.start === "string" ? req.query.start : null,
        endKey: typeof req.query.end === "string" ? req.query.end : null,
        nowMs: now(),
        includeOpenCode: !(req.query.includeOpenCode === "0" || req.query.includeOpenCode === "false"),
      })
    );
  });
  // Reset the counted totals and history; optional ?sparkId= limits it to one Spark.
  app.delete("/api/llm-token-totals", (req, res) => {
    const sparkId = typeof req.query?.sparkId === "string" && req.query.sparkId ? req.query.sparkId : undefined;
    res.json({ removed: ledger.reset({ sparkId }) });
  });
  return app.get("/api/llm-token-totals", createLlmTokenTotalsHandler(ledger));
}

/**
 * Own the ledger lifecycle: sampling tick + graceful close. The tick derives
 * observations straight from orderedSnapshots() (same input the fleet-energy
 * sampler uses), so nothing else in the server needs to know this exists.
 */
export function createLlmTokenRuntime({
  ledger,
  orderedSnapshots,
  now = Date.now,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  logError = console.error,
}) {
  let started = false;
  let stopped = false;
  let timer = null;
  let stopResult = false;

  const reportError = (message, error) => {
    try {
      logError(message, error);
    } catch {
      // Logging must never prevent shutdown from continuing.
    }
  };

  const tick = () => {
    if (stopped) return;
    try {
      ledger.record(extractTokenObservations(orderedSnapshots()), now());
    } catch (error) {
      reportError("llm token ledger sample error", error);
    }
  };

  return {
    start() {
      if (started || stopped) return false;
      started = true;
      tick();
      timer = setIntervalFn(tick, TOKEN_SAMPLE_INTERVAL_MS);
      return true;
    },

    stop() {
      if (stopped) return stopResult;
      stopped = true;
      if (timer !== null) {
        try {
          clearIntervalFn(timer);
        } catch (error) {
          reportError("llm token ledger timer shutdown error", error);
        }
        timer = null;
      }
      try {
        ledger.close();
        stopResult = true;
      } catch (error) {
        reportError("llm token ledger shutdown error", error);
      }
      return stopResult;
    },
  };
}
