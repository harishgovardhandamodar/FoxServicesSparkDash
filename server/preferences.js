/**
 * Cross-device browser preference sync: a tiny key/value store on the server
 * (config/browser-prefs.json) holding the per-browser preferences clients
 * choose to sync (theme, hour cycle, sidebar, ranges, cost models). Values
 * are validated against a fixed key list with bounded sizes; the store is
 * last-write-wins by client timestamp, with stale writes refused (409) so an
 * offline device cannot clobber newer choices from another browser.
 */
import fs from "node:fs";
import path from "node:path";
import { atomicWrite } from "./util/atomicWrite.js";

const STRING_KEYS = new Set(["theme", "hourCycle", "rangeTokens", "rangeCost", "rangeEnergy"]);
const BOOL_KEYS = new Set(["themeSchedule", "sidebarHidden"]);
const ARRAY_KEYS = new Set(["costModels"]);

export const PREFERENCE_KEYS = [...STRING_KEYS, ...BOOL_KEYS, ...ARRAY_KEYS];

export function sanitizePreferences(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const out = {};
  for (const key of STRING_KEYS) {
    const v = input[key];
    if (typeof v === "string" && v.length > 0 && v.length <= 64) out[key] = v;
  }
  for (const key of BOOL_KEYS) {
    if (typeof input[key] === "boolean") out[key] = input[key];
  }
  for (const key of ARRAY_KEYS) {
    const v = input[key];
    if (Array.isArray(v)) {
      out[key] = v.filter((x) => typeof x === "string" && x.length > 0 && x.length <= 128).slice(0, 8);
    }
  }
  return out;
}

function loadState(filePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const prefs = sanitizePreferences(raw?.prefs);
    if (prefs && Number.isFinite(raw?.updatedAt)) return { prefs, updatedAt: Number(raw.updatedAt) };
  } catch {
    /* absent or corrupt: start empty */
  }
  return { prefs: {}, updatedAt: 0 };
}

export function registerPreferencesRoute(app, { filePath } = {}) {
  const target = filePath || path.join(process.cwd(), "config", "browser-prefs.json");
  let state = loadState(target);

  app.get("/api/preferences", (_req, res) => {
    res.json({ prefs: Object.keys(state.prefs).length > 0 ? state.prefs : null, updatedAt: state.updatedAt });
  });

  app.put("/api/preferences", (req, res) => {
    const incoming = sanitizePreferences(req.body?.prefs);
    if (!incoming) return res.status(400).json({ error: "prefs must be an object" });
    const ts = Number.isFinite(req.body?.updatedAt) ? Number(req.body.updatedAt) : Date.now();
    if (ts < state.updatedAt) {
      return res.status(409).json({ error: "Stale preferences", prefs: state.prefs, updatedAt: state.updatedAt });
    }
    state = { prefs: { ...state.prefs, ...incoming }, updatedAt: ts };
    try {
      atomicWrite(target, JSON.stringify(state));
    } catch {
      /* in-memory state still applies for this session */
    }
    return res.json({ prefs: state.prefs, updatedAt: state.updatedAt });
  });
}
