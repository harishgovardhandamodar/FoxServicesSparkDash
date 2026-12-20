/**
 * Data-source status + manual sync/clear for the Diagnostics page:
 * Fox-services gateway imports, the OpenCode CSV snapshot import, and the
 * LiteLLM price catalog. Read-only status plus two POST actions per source;
 * clearing a source forgets only that source's imported series/cursor/cache.
 */
import { MAX_DAILY_DAYS, MAX_HOURLY_HOURS } from "./llmtokens/LlmTokenLedger.js";
import { BUCKET_TIERS } from "./metrics/historyTiers.js";

export const DATA_SOURCE_IDS = ["fox-services", "opencode", "litellm"];

export function buildDataSourceStatus({ foxServices = null, openCode = null, modelPrices = null, retention = null, now = Date.now() } = {}) {
  const foxEntries = foxServices ? foxServices.status() : [];
  const oc = openCode ? openCode.status() : null;
  const prices = modelPrices?.status ? modelPrices.status() : null;
  return {
    generatedAt: now,
    retention: {
      tokenHistoryHours: retention?.tokenHistoryHours ?? MAX_HOURLY_HOURS,
      tokenHistoryDays: retention?.tokenHistoryDays ?? MAX_DAILY_DAYS,
      metricsTiers: BUCKET_TIERS.map((t) => ({
        stepMinutes: Math.round(t.stepMs / 60_000),
        retentionHours: Math.round(t.retentionMs / 3_600_000),
      })),
    },
    sources: [
      {
        id: "fox-services",
        configured: foxEntries.length > 0,
        entries: foxEntries.map((e) => ({
          key: e.sourceId,
          label: e.label,
          port: e.port,
          cursor: e.cursor,
          lastPollAt: e.lastPollAt,
          lastSuccessAt: e.lastSuccessAt,
          lastError: e.lastError,
        })),
      },
      {
        id: "opencode",
        configured: Boolean(oc?.configured),
        entries: oc
          ? [
              {
                key: "opencode-usage",
                label: "OpenCode usage",
                detail: oc.fileName,
                hashPrefix: oc.hashPrefix,
                lastPollAt: oc.lastPollAt,
                lastSuccessAt: oc.lastSuccessAt,
                lastImportAt: oc.lastImportAt,
                lastError: oc.lastError,
              },
            ]
          : [],
      },
      {
        id: "litellm",
        configured: Boolean(prices?.refreshEnabled),
        entries: prices
          ? [
              {
                key: "litellm-catalog",
                label: "LiteLLM catalog",
                fetchedAt: prices.fetchedAt,
                stale: prices.stale,
                models: prices.models,
                lastError: prices.lastError,
              },
            ]
          : [],
      },
    ],
  };
}

async function invokeModelPricesRefresh(modelPrices) {
  const capture = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  await modelPrices({ method: "POST" }, capture);
  return capture;
}

export function registerDataSourcesRoute(app, { foxServices = null, openCode = null, modelPrices = null, getRetention = null } = {}) {
  const statusPayload = () =>
    buildDataSourceStatus({ foxServices, openCode, modelPrices, retention: getRetention ? getRetention() : null });

  app.get("/api/data-sources", (_req, res) => {
    res.json(statusPayload());
  });

  app.post("/api/data-sources/:id/sync", async (req, res) => {
    const id = req.params.id;
    try {
      if (id === "fox-services") {
        if (!foxServices) return res.status(503).json({ error: "Fox-services import is not available" });
        await foxServices.poll();
      } else if (id === "opencode") {
        if (!openCode) return res.status(503).json({ error: "OpenCode import is not available" });
        await openCode.poll();
      } else if (id === "litellm") {
        if (!modelPrices?.status) return res.status(503).json({ error: "Price catalog is not available" });
        if (!modelPrices.status().refreshEnabled) {
          return res.status(409).json({
            error: "Outbound price refresh is disabled. Set MODEL_PRICES_FETCH=1 on the server to refresh from GitHub.",
            ...statusPayload(),
          });
        }
        const capture = await invokeModelPricesRefresh(modelPrices);
        if (capture.statusCode >= 400) {
          return res.status(capture.statusCode).json({
            error: capture.body?.error || "Price catalog refresh failed",
            ...statusPayload(),
          });
        }
      } else {
        return res.status(404).json({ error: "Unknown data source" });
      }
      return res.json(statusPayload());
    } catch (err) {
      return res.status(500).json({ error: String(err?.message || err), ...statusPayload() });
    }
  });

  app.post("/api/data-sources/:id/clear", (req, res) => {
    const id = req.params.id;
    try {
      if (id === "fox-services") {
        if (!foxServices) return res.status(503).json({ error: "Fox-services import is not available" });
        foxServices.clear();
      } else if (id === "opencode") {
        if (!openCode) return res.status(503).json({ error: "OpenCode import is not available" });
        openCode.clear();
      } else if (id === "litellm") {
        if (!modelPrices?.clearCache) return res.status(503).json({ error: "Price catalog is not available" });
        modelPrices.clearCache();
      } else {
        return res.status(404).json({ error: "Unknown data source" });
      }
      return res.json(statusPayload());
    } catch (err) {
      return res.status(500).json({ error: String(err?.message || err), ...statusPayload() });
    }
  });
}
