import { apiFetch } from "./client";

export interface DataSourceEntry {
  key: string;
  label: string;
  port?: number;
  cursor?: number | null;
  detail?: string | null;
  hashPrefix?: string | null;
  fetchedAt?: number | null;
  stale?: boolean;
  models?: number;
  lastPollAt?: number | null;
  lastSuccessAt?: number | null;
  lastImportAt?: number | null;
  lastError: { message: string; at: number } | null;
}

export interface DataSourceStatus {
  id: string;
  configured: boolean;
  entries: DataSourceEntry[];
}

export interface DataSources {
  generatedAt: number;
  retention: {
    tokenHistoryHours: number;
    tokenHistoryDays: number;
    metricsTiers: { stepMinutes: number; retentionHours: number }[];
  };
  sources: DataSourceStatus[];
}

export function fetchDataSources(): Promise<DataSources> {
  return apiFetch("/api/data-sources");
}

export function syncDataSource(id: string): Promise<DataSources> {
  return apiFetch(`/api/data-sources/${id}/sync`, { method: "POST" });
}

export function clearDataSource(id: string): Promise<DataSources> {
  return apiFetch(`/api/data-sources/${id}/clear`, { method: "POST" });
}
