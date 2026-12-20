import { apiFetch } from "./client";

export interface ConfigImportSummary {
  sparksAdd: string[];
  sparksUpdate: string[];
  settingsKeys: number;
  alertRules: number;
  alertChannelsSkipped: number;
}

export interface ConfigImportResult {
  settingsApplied: boolean;
  sparksAdded: string[];
  sparksUpdated: string[];
  sparkErrors: { id: string; error: string }[];
  alertsApplied: boolean;
  warnings: string[];
}

/** The redacted configuration bundle (settings + public sparks + alert metadata). */
export function fetchConfigExport(): Promise<Record<string, unknown>> {
  return apiFetch("/api/config/export");
}

export function previewConfigImport(bundle: unknown): Promise<{ summary: ConfigImportSummary }> {
  return apiFetch("/api/config/import/preview", { method: "POST", body: JSON.stringify({ bundle }) });
}

export function applyConfigImport(bundle: unknown): Promise<{ summary: ConfigImportSummary; result: ConfigImportResult }> {
  return apiFetch("/api/config/import", { method: "POST", body: JSON.stringify({ bundle }) });
}
