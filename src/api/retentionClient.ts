import { apiFetch } from "./client";

export interface RetentionPreview {
  tokens: {
    days: number;
    hours: number;
    dailyKept: number;
    dailyRemoved: number;
    hourlyKept: number;
    hourlyRemoved: number;
  };
  events: { max: number; current: number; removed: number };
  current: { tokenRetentionDays: number; tokenRetentionHours: number; eventsRetentionCount: number };
}

/** Ask how much history the given retention values would prune (no mutation). */
export function previewRetention(input: {
  tokenRetentionDays?: number | null;
  tokenRetentionHours?: number | null;
  eventsRetentionCount?: number | null;
}): Promise<RetentionPreview> {
  return apiFetch("/api/retention/preview", { method: "POST", body: JSON.stringify(input) });
}
