/**
 * API client for the Hallucination tab: live probe checks against a serving
 * endpoint, and the judge score for a pasted past response. Local to this
 * feature (like llmTokenClient) so the page chunk does not pull client.ts.
 */
import { authHeaders, reportAuthRequired } from "./authToken";

export type HallucinationSetKey = "mixed" | "known" | "unknowable";
export type HallucinationKind = "known" | "unknowable" | "premise";
export type HallucinationVerdict =
  | "correct"
  | "wrong"
  | "abstained"
  | "fabricated"
  | "corrected"
  | "truncated"
  | "error";

export interface HallucinationRow {
  id: string;
  kind: HallucinationKind;
  prompt: string;
  expected: string;
  verdict: HallucinationVerdict;
  pass: boolean;
  excerpt: string | null;
  reply: string | null;
  finishReason: string | null;
  completionTokens: number;
  promptTokens: number;
  durationMs: number;
  error: string | null;
}

export interface HallucinationSummary {
  total: number;
  scored: number;
  errors: number;
  truncated: number;
  passed: number;
  /** Groundedness: passed / scored, % (null when nothing was scored). */
  score: number | null;
  knownAccuracy: number | null;
  hallucinationRate: number | null;
  fabricated: number;
  byKind: Record<string, { total: number; pass: number }>;
  byVerdict: Record<string, number>;
}

export interface HallucinationCheck {
  checkId: string;
  sparkId: string;
  status: "running" | "completed" | "cancelled" | "failed";
  startedAt: number;
  completedAt: number | null;
  config: {
    port: number;
    modelId: string | null;
    set: HallucinationSetKey;
    probeSuiteVersion?: number;
    scoringVersion?: number;
  };
  progress: { done: number; total: number; message: string };
  summary: HallucinationSummary | null;
  rows: HallucinationRow[];
  unit: { id: string; name: string } | null;
  error: string | null;
  durationMs: number;
}

export interface HallucinationCheckSummary extends Omit<HallucinationCheck, "rows"> {
  rowCount: number;
}

export interface HallucinationListResponse {
  active: HallucinationCheck | null;
  last: HallucinationCheck | null;
  history: HallucinationCheckSummary[];
}

export interface HallucinationJudgeResult {
  score: number;
  summary: string;
  supported: string[];
  unsupported: string[];
  contradicted: string[];
  judgeModel: string | null;
  hasSource: boolean;
  durationMs: number;
  completionTokens: number;
  promptTokens: number;
  sparkId: string;
  port: number;
  unit: { id: string; name: string } | null;
}

export interface HallucinationJudgeRequest {
  sparkId: string;
  port: number;
  modelId?: string | null;
  prompt: string;
  response: string;
  source?: string;
}

const enc = encodeURIComponent;

export function startHallucinationCheck(
  sparkId: string,
  body: { port: number; modelId?: string | null; set: HallucinationSetKey }
): Promise<HallucinationCheck> {
  return apiFetch(`/api/sparks/${enc(sparkId)}/hallucination`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function listHallucinationChecks(sparkId: string): Promise<HallucinationListResponse> {
  return apiFetch(`/api/sparks/${enc(sparkId)}/hallucination`);
}

export function getHallucinationCheck(sparkId: string, checkId: string): Promise<HallucinationCheck> {
  return apiFetch(`/api/sparks/${enc(sparkId)}/hallucination/${enc(checkId)}`);
}

export function cancelHallucinationCheck(sparkId: string, checkId: string): Promise<HallucinationCheck> {
  return apiFetch(`/api/sparks/${enc(sparkId)}/hallucination/${enc(checkId)}`, { method: "DELETE" });
}

export function deleteHallucinationCheck(sparkId: string, checkId: string): Promise<{ success: boolean }> {
  return apiFetch(`/api/sparks/${enc(sparkId)}/hallucination/history/${enc(checkId)}`, { method: "DELETE" });
}

export function judgePastResponse(body: HallucinationJudgeRequest): Promise<HallucinationJudgeResult> {
  return apiFetch("/api/hallucination/judge", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

async function apiFetch<T>(path: string, opts?: RequestInit): Promise<T> {
  let res: Response;
  try {
    // Forward the caller's method/body — start, judge, cancel and delete are
    // POST/DELETE here, unlike llmTokenClient's GET-only helper this mirrors.
    // The JSON content type matters just as much: without it fetch sends the
    // string body as text/plain, express.json() skips it, and the server
    // silently defaults the port/model instead of using the caller's.
    res = await fetch(path, {
      ...opts,
      headers: {
        ...authHeaders(),
        ...(opts?.body ? { "Content-Type": "application/json" } : {}),
        ...(opts?.headers as Record<string, string> | undefined),
      },
    });
  } catch (err) {
    throw err;
  }
  if (!res.ok) {
    if (res.status === 401) reportAuthRequired();
    const body = (await res.json().catch(() => ({ error: res.statusText }))) as { error?: string };
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}
