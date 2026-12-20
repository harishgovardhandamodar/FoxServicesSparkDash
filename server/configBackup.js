/**
 * Configuration backup: export a redacted bundle (settings, public spark
 * configs without secrets, alert rules/channels metadata) and re-import it
 * with a preview step. Secrets are never exported and never imported:
 * SSH passwords, LLM API keys and alert channel URLs stay operator-entered.
 */
import { isValidSparkId } from "./validate.js";

export const CONFIG_BUNDLE_FORMAT = "foxdash-config";
export const CONFIG_BUNDLE_VERSION = 1;
const MAX_SPARKS = 64;

function stripSparkSecrets(spark) {
  if (!spark || typeof spark !== "object") return spark;
  const ssh = { ...(spark.ssh || {}) };
  delete ssh.password;
  delete ssh.hasPassword;
  const { llmApiKeys: _llmKeys, llmApiKeyPorts: _ports, detectedMacAddress: _detected, ...rest } = spark;
  return { ...rest, ssh };
}

export function buildConfigExport({ settings, sparks, alerts = null, now = Date.now() }) {
  return {
    format: CONFIG_BUNDLE_FORMAT,
    version: CONFIG_BUNDLE_VERSION,
    exportedAt: now,
    settings: { ...settings },
    sparks: (sparks ?? []).map(stripSparkSecrets),
    alerts: alerts
      ? {
          repeatIntervalMin: alerts.repeatIntervalMin ?? 0,
          rules: (alerts.rules ?? []).map((r) => ({ id: r.id, overrides: { ...(r.overrides || {}) } })),
          channels: (alerts.channels ?? []).map((c) => ({
            id: c.id,
            name: c.name,
            type: c.type,
            enabled: c.enabled,
            minSeverity: c.minSeverity,
            hasUrl: Boolean(c.hasUrl),
          })),
        }
      : null,
  };
}

/** Validate a bundle for preview/import. Returns a normalized bundle or throws with .status. */
export function validateConfigBundle(input) {
  const fail = (message, status = 400) => {
    const err = new Error(message);
    err.status = status;
    throw err;
  };
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("Config bundle must be an object");
  if (input.format !== CONFIG_BUNDLE_FORMAT) fail(`Expected a ${CONFIG_BUNDLE_FORMAT} bundle`);
  if (input.version !== CONFIG_BUNDLE_VERSION) fail(`Unsupported config bundle version: ${input.version}`);
  const settings = input.settings ?? {};
  if (typeof settings !== "object" || Array.isArray(settings)) fail("Bundle settings must be an object");
  const sparks = input.sparks ?? [];
  if (!Array.isArray(sparks)) fail("Bundle sparks must be an array");
  if (sparks.length > MAX_SPARKS) fail(`Bundle has too many units (max ${MAX_SPARKS})`);
  const cleanSparks = sparks.map((s, i) => {
    if (!s || typeof s !== "object" || typeof s.id !== "string" || !s.id) fail(`Bundle spark at index ${i} is missing an id`);
    if (!isValidSparkId(s.id)) fail(`Bundle spark id is invalid: ${s.id}`);
    return stripSparkSecrets(s);
  });
  const seen = new Set();
  for (const s of cleanSparks) {
    if (seen.has(s.id)) fail(`Duplicate spark id in bundle: ${s.id}`);
    seen.add(s.id);
  }
  let alerts = null;
  if (input.alerts != null) {
    if (typeof input.alerts !== "object" || Array.isArray(input.alerts)) fail("Bundle alerts must be an object");
    const rules = {};
    for (const r of Array.isArray(input.alerts.rules) ? input.alerts.rules : []) {
      if (r && typeof r.id === "string" && r.overrides && typeof r.overrides === "object") rules[r.id] = r.overrides;
    }
    alerts = {
      repeatIntervalMin: input.alerts.repeatIntervalMin,
      rules,
      channelCount: Array.isArray(input.alerts.channels) ? input.alerts.channels.length : 0,
    };
  }
  return { settings, sparks: cleanSparks, alerts };
}

export function summarizeConfigImport(bundle, existingSparkIds) {
  const existing = new Set(existingSparkIds ?? []);
  return {
    sparksAdd: bundle.sparks.filter((s) => !existing.has(s.id)).map((s) => s.id),
    sparksUpdate: bundle.sparks.filter((s) => existing.has(s.id)).map((s) => s.id),
    settingsKeys: Object.keys(bundle.settings).length,
    alertRules: bundle.alerts ? Object.keys(bundle.alerts.rules).length : 0,
    alertChannelsSkipped: bundle.alerts?.channelCount ?? 0,
  };
}

export function registerConfigBackupRoute(app, { registry, getSettings, updateSettings, alertsRuntime = null, onSettingsApplied = null } = {}) {
  app.get("/api/config/export", (_req, res) => {
    res.json(
      buildConfigExport({
        settings: getSettings(),
        sparks: registry.publicSparks,
        alerts: alertsRuntime ? alertsRuntime.publicConfig() : null,
      })
    );
  });

  app.post("/api/config/import/preview", (req, res) => {
    try {
      const bundle = validateConfigBundle(req.body?.bundle ?? req.body);
      res.json({ summary: summarizeConfigImport(bundle, registry.sparkIds) });
    } catch (err) {
      res.status(err.status || 400).json({ error: err.message || "Invalid config bundle" });
    }
  });

  app.post("/api/config/import", async (req, res) => {
    let bundle;
    try {
      bundle = validateConfigBundle(req.body?.bundle ?? req.body);
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message || "Invalid config bundle" });
    }
    const result = { settingsApplied: false, sparksAdded: [], sparksUpdated: [], sparkErrors: [], alertsApplied: false, warnings: [] };

    try {
      const newSettings = updateSettings(bundle.settings);
      result.settingsApplied = true;
      onSettingsApplied?.(newSettings);
    } catch (err) {
      result.warnings.push(`Settings not applied: ${err.message}`);
    }

    for (const spark of bundle.sparks) {
      try {
        if (registry.getSpark(spark.id)) {
          registry.updateSpark(spark.id, spark);
          result.sparksUpdated.push(spark.id);
        } else {
          registry.addSpark(spark);
          result.sparksAdded.push(spark.id);
        }
      } catch (err) {
        result.sparkErrors.push({ id: spark.id, error: err.message });
      }
    }

    if (bundle.alerts && alertsRuntime) {
      try {
        await alertsRuntime.updateConfig({ repeatIntervalMin: bundle.alerts.repeatIntervalMin, rules: bundle.alerts.rules });
        result.alertsApplied = true;
      } catch (err) {
        result.warnings.push(`Alert rules not applied: ${err.message}`);
      }
      if (bundle.alerts.channelCount > 0) {
        result.warnings.push("Alert channels were not imported (their URLs are secrets): re-enter them in Settings → Alerts.");
      }
    }
    return res.json({ summary: summarizeConfigImport(bundle, registry.sparkIds), result });
  });
}
