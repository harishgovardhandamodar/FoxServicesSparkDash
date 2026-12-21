/**
 * API client for the Spark-Cluster tab: coordinated fabric + serving bench
 * runs and their persisted reports. Local to this feature (like
 * hallucinationClient) so the page chunk does not pull client.ts.
 */
import { authHeaders, reportAuthRequired } from "./authToken";

export interface ClusterContainerRecipe {
  name: string;
  image: string;
  runtime: string;
  id: string;
}

export interface ClusterBenchConfig {
  nodeIds: string[];
  endpointSparkId: string;
  port: number;
  modelId: string | null;
  promptTokens: number;
  maxTokens: number;
  concurrencies: number[];
  suite?: string[];
  preset?: string;
  temperature: number;
  fabric: boolean;
  fabricBytes: number;
  container?: ClusterContainerRecipe | null;
}

export interface ClusterScenarioResult {
  id: string;
  kind: string;
  contextTokens: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  ttftMs: number;
  prefillTps: number;
  decodeTps: number;
  totalMs: number;
  energyWh: number;
  costEur: number | null;
  error: string | null;
}

export interface ClusterScenarioCatalogEntry {
  id: string;
  kind: string;
  promptTokens: number;
  maxTokens: number;
}

export interface ClusterBenchProgress {
  phase: string;
  message: string;
  elapsedMs: number;
  currentConcurrency: number | null;
  live: { fleetWatts: number | null; fabricBps: number | null; memUsedTotal: number | null } | null;
}

export interface ClusterFabricResult {
  from: string;
  to: string;
  fromIp?: string;
  toIp?: string;
  netdev?: string;
  linkRateGbps?: number | null;
  bytes: number | null;
  seconds: number | null;
  gbps: number | null;
  method: string;
  error?: string;
}

export interface ClusterPrefillResult {
  promptTokens: number;
  prefillTps: number;
  ttftMs: number;
  totalMs: number;
  completionTokens: number;
  error: string | null;
}

export interface ClusterWaveResult {
  concurrency: number;
  streamsOk: number;
  streamsFailed: number;
  meanDecodeTps: number;
  medianDecodeTps: number;
  meanTtftMs: number;
  aggregateDecodeTps: number;
  totalCompletionTokens: number;
  durationMs: number;
  error: string | null;
}

export interface ClusterSample {
  kind: string;
  prompt?: string;
  promptHead?: string;
  promptTokens: number;
  output: string;
  completionTokens: number;
  ttftMs: number;
  decodeTps: number;
  error: string | null;
}

export interface ClusterSeriesPoint {
  t: number;
  watts: number | null;
  fabricBps: number | null;
  memUsed: number | null;
  nodes: Record<
    string,
    { watts: number | null; memUsed: number | null; memTotal: number | null; roceBps: number | null }
  >;
}

export interface ClusterBenchResults {
  endpointSparkId: string;
  endpointName: string;
  nodeIds: string[];
  modelId: string | null;
  port: number | null;
  durationMs: number;
  prefill: ClusterPrefillResult | null;
  waves: ClusterWaveResult[];
  scenarios?: ClusterScenarioResult[];
  costs?: { currency: string; totalEur: number | null } | null;
  peakDecodeTps: number;
  totalCompletionTokens: number;
  energy: {
    totalWh: number;
    byNode: Record<string, { wh: number; coveredMs: number; peakMemBytes: number | null; memTotalBytes: number | null }>;
    whPer1kTokens: number | null;
  } | null;
  fabric: ClusterFabricResult[];
  samples: ClusterSample[];
  series: ClusterSeriesPoint[];
}

export interface ClusterBenchJob {
  benchId: string;
  status: string;
  sparkId: string | null;
  createdAt: number;
  startedAt: number;
  finishedAt: number | null;
  config: ClusterBenchConfig;
  progress: ClusterBenchProgress;
  results: ClusterBenchResults | null;
  error: string | null;
}

export interface ClusterBenchHistoryItem {
  benchId: string;
  status: string;
  createdAt: number;
  finishedAt: number | null;
  config: ClusterBenchConfig;
  error: string | null;
  headline: {
    prefillTps: number | null;
    peakDecodeTps: number | null;
    totalCompletionTokens: number | null;
    energyWh: number | null;
    fabricGbps: number | null;
  } | null;
}

const enc = encodeURIComponent;

async function apiFetch<T>(path: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...opts,
    headers: {
      ...(opts?.body ? { "Content-Type": "application/json" } : {}),
      ...authHeaders(),
      ...(opts?.headers ?? {}),
    },
  });
  if (res.status === 401) reportAuthRequired();
  const data = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
  return data as T;
}

export interface ClusterBenchStartRequest {
  nodeIds: string[];
  endpointSparkId: string;
  port?: number;
  modelId?: string | null;
  /** Detected Podman/Docker LLM container on the endpoint node (by name/id). */
  podmanContainer?: string;
  container?: ClusterContainerRecipe | null;
  promptTokens?: number;
  maxTokens?: number;
  concurrencies?: number[];
  suite?: string[];
  preset?: string;
  temperature?: number;
  fabric?: boolean;
  fabricBytes?: number;
}

export function startClusterBench(body: ClusterBenchStartRequest): Promise<ClusterBenchJob> {
  return apiFetch("/api/cluster-bench", { method: "POST", body: JSON.stringify(body) });
}

export function getClusterScenarios(): Promise<{
  scenarios: ClusterScenarioCatalogEntry[];
  presets: Record<string, string[]>;
}> {
  return apiFetch("/api/cluster-bench/scenarios");
}

export function getActiveClusterBench(): Promise<{ job: ClusterBenchJob | null }> {
  return apiFetch("/api/cluster-bench/active");
}

export function getClusterBench(benchId: string): Promise<ClusterBenchJob> {
  return apiFetch(`/api/cluster-bench/${enc(benchId)}`);
}

export function cancelClusterBench(benchId: string): Promise<{ success: boolean }> {
  return apiFetch(`/api/cluster-bench/${enc(benchId)}/cancel`, { method: "POST" });
}

export function listClusterBenchHistory(): Promise<{ runs: ClusterBenchHistoryItem[] }> {
  return apiFetch("/api/cluster-bench/history");
}

export function clearClusterBenchHistory(): Promise<{ success: boolean }> {
  return apiFetch("/api/cluster-bench/history", { method: "DELETE" });
}

// ─── MiaAI-Lab recipes + HuggingFace token ──────────────────────────────────

export interface ClusterRecipeSummary {
  name: string;
  description: string;
  htmlUrl: string;
  stars: number;
  pushedAt: string | null;
  language: string | null;
  topics: string[];
  defaultBranch: string;
  archived: boolean;
  isRecipe: boolean;
  isDeepSeek: boolean;
  /** "github" (MiaAI-Lab account) or "local" (staged tree on this host). */
  source?: string;
}

export interface ClusterRecipeDetail {
  repo: ClusterRecipeSummary;
  branch: string;
  truncated: boolean;
  source?: string;
  readme: string | null;
  readmePath: string | null;
  composeFiles: { path: string; content: string }[];
  dockerfiles: { path: string; content: string }[];
  envExample: { path: string; content: string } | null;
  prepScript?: { path: string; content: string | null } | null;
  scripts: string[];
}

export interface ClusterRecipeDeployResult {
  repo: string;
  composePath: string;
  dir: string;
  runtime: string;
  hfTokenWritten: boolean;
  envExtraLines?: number;
  durationMs: number;
  outputTail: string;
  source?: string;
}

export interface HfTokenView {
  configured: boolean;
  hint: string | null;
}

export function listClusterRecipes(): Promise<{
  owner: string;
  recipes: ClusterRecipeSummary[];
  fetchedAt: string;
  cached: boolean;
  githubError?: string | null;
  localRoot?: string | null;
}> {
  return apiFetch("/api/cluster/recipes");
}

export function getClusterRecipe(repo: string): Promise<ClusterRecipeDetail> {
  return apiFetch(`/api/cluster/recipes/${enc(repo)}`);
}

export function deployClusterRecipe(
  repo: string,
  body: { sparkId: string; composePath?: string | null; envExtra?: string }
): Promise<ClusterRecipeDeployResult> {
  return apiFetch(`/api/cluster/recipes/${enc(repo)}/deploy`, { method: "POST", body: JSON.stringify(body) });
}

export function getHfToken(): Promise<HfTokenView> {
  return apiFetch("/api/cluster/hf-token");
}

export function setHfToken(token: string): Promise<HfTokenView> {
  return apiFetch("/api/cluster/hf-token", { method: "PUT", body: JSON.stringify({ token }) });
}

export function clearHfToken(): Promise<HfTokenView> {
  return apiFetch("/api/cluster/hf-token", { method: "DELETE" });
}
