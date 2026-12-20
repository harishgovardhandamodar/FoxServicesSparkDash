/**
 * Saved views: named per-page filter presets kept in this browser only.
 * Params are plain JSON records (strings/booleans/string arrays); each page
 * validates and applies its own shape. Built-in presets live with their
 * pages; this store only persists the user's own.
 */
export type PresetParams = Record<string, string | boolean | string[]>;

export interface ViewPreset {
  id: string;
  name: string;
  kind: string;
  params: PresetParams;
}

export const VIEW_PRESETS_KEY = "foxdash.viewPresets.v1";
const MAX_PRESETS = 20;
const MAX_NAME = 60;

function validParams(params: unknown): params is PresetParams {
  if (!params || typeof params !== "object" || Array.isArray(params)) return false;
  return Object.values(params as Record<string, unknown>).every(
    (v) =>
      typeof v === "string" ||
      typeof v === "boolean" ||
      (Array.isArray(v) && v.every((x) => typeof x === "string"))
  );
}

export function readViewPresets(): ViewPreset[] {
  try {
    const raw = localStorage.getItem(VIEW_PRESETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is ViewPreset =>
        !!p &&
        typeof p === "object" &&
        typeof (p as ViewPreset).id === "string" &&
        typeof (p as ViewPreset).name === "string" &&
        typeof (p as ViewPreset).kind === "string" &&
        validParams((p as ViewPreset).params)
    );
  } catch {
    return [];
  }
}

function writeViewPresets(presets: ViewPreset[]): void {
  try {
    localStorage.setItem(VIEW_PRESETS_KEY, JSON.stringify(presets.slice(0, MAX_PRESETS)));
  } catch {
    /* private mode: presets just do not persist */
  }
}

export function saveViewPreset(kind: string, name: string, params: PresetParams): ViewPreset {
  const preset: ViewPreset = {
    id: `custom:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name: name.trim().slice(0, MAX_NAME),
    kind,
    params,
  };
  writeViewPresets([preset, ...readViewPresets()].slice(0, MAX_PRESETS));
  return preset;
}

export function deleteViewPreset(id: string): void {
  writeViewPresets(readViewPresets().filter((p) => p.id !== id));
}
