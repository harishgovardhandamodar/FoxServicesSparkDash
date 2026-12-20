import { apiFetch } from "./client";

export type CollectorDomainStatus = "ok" | "error" | "unknown";

export interface CollectorDomainDiagnostics {
  status: CollectorDomainStatus;
  lastPollAt: number | null;
  lastSuccessAt: number | null;
  lastDurationMs: number | null;
  lastDurationAt: number | null;
  lastError: { message: string; at: number } | null;
  pollIntervalMs: number | null;
}

export interface CollectorDiagnostics {
  sparkId: string;
  name: string;
  online: boolean;
  domains: Record<string, CollectorDomainDiagnostics>;
}

export interface StateFileDiagnostics {
  label: string;
  name: string;
  exists: boolean;
  bytes: number | null;
  modifiedAt: number | null;
}

export interface Diagnostics {
  generatedAt: number;
  version: string | null;
  process: {
    pid: number;
    uptimeSeconds: number;
    nodeVersion: string;
    platform: string;
    arch: string;
    memory: {
      rssBytes: number | null;
      heapUsedBytes: number | null;
      heapTotalBytes: number | null;
    };
  };
  eventLoop: {
    meanMs: number | null;
    p50Ms: number | null;
    p99Ms: number | null;
    maxMs: number | null;
  } | null;
  collectors: CollectorDiagnostics[];
  stateFiles: StateFileDiagnostics[];
  stateTotalBytes: number;
  writeFailures: { name: string; message: string; at: number }[];
}

export function fetchDiagnostics(): Promise<Diagnostics> {
  return apiFetch("/api/diagnostics");
}
