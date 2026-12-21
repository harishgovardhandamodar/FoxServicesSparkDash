/**
 * ClusterBench — coordinated benchmark for a DGX-Spark cluster joined over
 * ConnectX-7 (RoCE): fabric transfer probe between the nodes, a large-context
 * prefill measurement, and concurrent decode waves against the model endpoint,
 * with per-node energy/memory/fabric sampling throughout and a persisted
 * report (samples + outputs included).
 *
 * The manager is transport-agnostic: snapshot access, the streaming runner and
 * the fabric transfer are injected (defaults below use the registry monitors,
 * LlmStreaming and a python3 socket transfer over the CX7 IPs), so tests drive
 * it with fakes and no cluster is needed.
 */
import { randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { fileURLToPath } from "url";
import { atomicWrite } from "../util/atomicWrite.js";
import { HOST_PATHS } from "../config.js";
import {
  applyThinkingFlags,
  mean,
  median,
  round2,
  runStreamingRequest,
} from "./LlmStreaming.js";
import { pickDecodeBenchPrompts } from "../../src/shared/llmPrompts.js";
import { formatLlmBaseUrl } from "../../src/shared/llmTarget.js";
import { buildContextPrompt } from "./contextFill.js";
import { tariffPriceAt } from "../../src/shared/energyTariff.js";
import { sshCommandSpec, sshExec } from "./ssh.js";

/** Netdev names end up in a shell command on the node; keep them to plain interface names. */
const NETDEV_RE = /^[A-Za-z0-9._-]{1,15}$/;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "../..");
const HISTORY_PATH =
  process.env.CLUSTER_BENCH_HISTORY_PATH || path.join(ROOT, "config", "cluster-bench-history.json");
const ACTIVE_PATH =
  process.env.CLUSTER_BENCH_ACTIVE_PATH || path.join(ROOT, "config", "cluster-bench-active.json");

const HISTORY_LIMIT = 20;
const SAMPLE_MS = 1_000;
const SERIES_MAX = 1_200;
const PER_REQUEST_TIMEOUT_MS = 360_000;
const FABRIC_TIMEOUT_MS = 90_000;
const FABRIC_BYTES = 512 * 1024 * 1024;
const ALLOWED_CONCURRENCIES = new Set([1, 2, 4, 8, 16]);
const ALLOWED_PROMPT_TOKENS = new Set([1024, 4096, 16384, 32768, 65536]);
const MAX_NODES = 4;
const DEFAULT_TEMPERATURE = 0.7;

/**
 * Usage-pattern scenarios: advice, coding, reasoning, summarisation and
 * extraction across context sizes. `promptTokens > 0` scenarios build their
 * prompt with buildContextPrompt (filler + task); others are verbatim.
 */
const SCENARIOS = [
  {
    id: "chat-short",
    kind: "chat",
    promptTokens: 0,
    maxTokens: 256,
    prompt: "Explain in two short paragraphs why the sky is blue, for a curious 12-year-old.",
  },
  {
    id: "advice-short",
    kind: "advice",
    promptTokens: 0,
    maxTokens: 384,
    prompt:
      "I am choosing between two laptops for local LLM development work: 128 GB unified memory with a slower CPU, or 96 GB with a faster CPU, same price. Give concrete advice on which matters more for running a 35B model locally, and what else I should check before deciding.",
  },
  {
    id: "advice-long",
    kind: "advice",
    promptTokens: 8192,
    maxTokens: 512,
    task: "Based on the background documents above, advise on migrating a small team's on-prem LLM serving from a single GPU server to a two-node DGX Spark cluster. Cover networking, failure modes and a phased rollout, citing specifics from the documents.",
  },
  {
    id: "coding-gen",
    kind: "coding",
    promptTokens: 0,
    maxTokens: 512,
    prompt:
      "Write a Python function that merges overlapping integer intervals and returns the merged list sorted by start. Include type hints, handle empty input, and add three unit tests using unittest.",
  },
  {
    id: "coding-debug",
    kind: "coding",
    promptTokens: 0,
    maxTokens: 512,
    prompt:
      "The following Python snippet fails intermittently with 'RuntimeError: Trying to backward through the graph a second time' only when gradient checkpointing is enabled:\n\n```python\nfor batch in loader:\n    loss = model(batch)\n    loss.backward()\n    optimizer.step()\n    optimizer.zero_grad()\n```\nExplain the likely bug and give the corrected code.",
  },
  {
    id: "coding-longctx",
    kind: "coding",
    promptTokens: 16384,
    maxTokens: 512,
    task: "Based on the code documents above, implement a token-bucket rate limiter in Python with an async acquire method. Match the style and naming used in the documents and note any API you relied on.",
  },
  {
    id: "reasoning-math",
    kind: "reasoning",
    promptTokens: 0,
    maxTokens: 512,
    prompt:
      "A reservoir holds 12,000 liters. A pump fills it at 45 liters/min while a drain empties it at 18 liters/min, but the pump stops for 7 minutes every hour for cooling. Starting empty, after how many whole hours is the reservoir first completely full? Show your reasoning step by step.",
  },
  {
    id: "reasoning-longctx",
    kind: "reasoning",
    promptTokens: 8192,
    maxTokens: 512,
    task: "Based on the background documents above, reason step by step about whether the proposed schedule is feasible, and conclude with a clear yes or no with the deciding constraint.",
  },
  {
    id: "summarize-16k",
    kind: "summarize",
    promptTokens: 16384,
    maxTokens: 512,
    task: "Summarize the document above in five bullet points, preserving every concrete figure (dates, counts, amounts) you find.",
  },
  {
    id: "summarize-64k",
    kind: "summarize",
    promptTokens: 65536,
    maxTokens: 1024,
    task: "Summarize the document above in five bullet points, preserving every concrete figure (dates, counts, amounts) you find.",
  },
  {
    id: "summarize-512k",
    kind: "summarize",
    promptTokens: 524288,
    maxTokens: 2048,
    task: "Summarize the entire book above: give the main thesis, the key point of each part, and every concrete figure (dates, counts, amounts) you find. Be structured and complete rather than brief.",
  },
  {
    id: "summarize-1m",
    kind: "summarize",
    promptTokens: 1000000,
    maxTokens: 2048,
    task: "Summarize the entire book above: give the main thesis, the key point of each part, and every concrete figure (dates, counts, amounts) you find. Be structured and complete rather than brief.",
  },
  {
    id: "extract-4k",
    kind: "extract",
    promptTokens: 4096,
    maxTokens: 256,
    task: "Extract every named person and company mentioned in the document above. Reply with a JSON list of objects with \"name\" and \"kind\" (\"person\" or \"company\") fields and nothing else.",
  },
];

export const SCENARIO_PRESETS = {
  quick: ["chat-short", "coding-gen"],
  standard: [
    "chat-short",
    "advice-short",
    "advice-long",
    "coding-gen",
    "coding-debug",
    "reasoning-math",
    "summarize-16k",
    "extract-4k",
  ],
  full: SCENARIOS.map((s) => s.id),
};

/** Public catalog for the Suite picker (ids, workflow kind, sizes). */
export function clusterScenarioCatalog() {
  return SCENARIOS.map(({ id, kind, promptTokens, maxTokens }) => ({ id, kind, promptTokens, maxTokens }));
}

function scenarioPrompt(scenario, salt) {
  return scenario.promptTokens > 0
    ? buildContextPrompt(scenario.promptTokens, salt, scenario.task)
    : scenario.prompt;
}

/** € cost of a sample slice under a TOU/flat tariff (settings timezone). */
function priceWindow(series, tariff, timeZone) {
  if (!tariff || !series.length) return null;
  let cost = 0;
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: timeZone || "UTC", hour: "2-digit", hourCycle: "h23", weekday: "short" });
  const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  for (let i = 1; i < series.length; i += 1) {
    const a = series[i - 1];
    const b = series[i];
    const wa = num(a.watts);
    const wb = num(b.watts);
    if (wa == null || wb == null) continue;
    const dtH = (b.t - a.t) / 3_600_000;
    if (dtH <= 0) continue;
    const parts = Object.fromEntries(fmt.formatToParts(new Date((a.t + b.t) / 2)).map((p) => [p.type, p.value]));
    const price = tariffPriceAt(tariff, Number(parts.hour) % 24, WD[parts.weekday] ?? 0);
    if (price == null || !Number.isFinite(price)) continue;
    cost += ((wa + wb) / 2) * dtH * (price / 1000);
  }
  return Math.round(cost * 10000) / 10000;
}

const FABRIC_SERVER_SCRIPT = `
import socket, sys, time, json
srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("0.0.0.0", 0))
srv.listen(1)
srv.settimeout(120)
print("READY %d" % srv.getsockname()[1], flush=True)
conn, _ = srv.accept()
total = 0
t0 = None
while True:
    data = conn.recv(1 << 20)
    if not data:
        break
    now = time.monotonic()
    if t0 is None:
        t0 = now
    total += len(data)
t1 = time.monotonic()
print("RESULT " + json.dumps({"bytes": total, "seconds": (t1 - t0) if t0 else 0}), flush=True)
`;

const FABRIC_CLIENT_SCRIPT = `
import socket, sys, time, json
host = sys.argv[1]
port = int(sys.argv[2])
nbytes = int(sys.argv[3])
s = socket.create_connection((host, port), timeout=30)
chunk = bytes(1 << 20)
sent = 0
t0 = time.monotonic()
while sent < nbytes:
    part = chunk if sent + len(chunk) <= nbytes else chunk[: nbytes - sent]
    s.sendall(part)
    sent += len(part)
elapsed = time.monotonic() - t0
s.close()
print("RESULT " + json.dumps({"bytes": sent, "seconds": elapsed}), flush=True)
`;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

function hostMountNs() {
  try {
    const ns = path.join(HOST_PATHS.PROC, "1", "ns", "mnt");
    return fs.existsSync(ns) ? ns : null;
  } catch {
    return null;
  }
}

/** Spawn a process, feed it `input`, collect stdout/stderr; kill on abort/timeout. */
function spawnCollect(file, args, { env, input = "", signal = null, timeoutMs = 0 } = {}) {
  return new Promise((resolve) => {
    const proc = spawn(file, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const kill = () => {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    };
    const onAbort = () => kill();
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    };
    if (signal) {
      if (signal.aborted) kill();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    if (timeoutMs > 0) timer = setTimeout(kill, timeoutMs);
    timer?.unref?.();
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (d) => {
      stdout += d;
    });
    proc.stderr.on("data", (d) => {
      stderr += d;
    });
    proc.on("error", (err) => finish({ code: null, stdout, stderr: stderr || String(err?.message || err) }));
    proc.on("close", (code) => finish({ code, stdout, stderr }));
    if (input) proc.stdin.end(input);
    else proc.stdin.end();
  });
}

/**
 * A spawned python3 on a node (directly for the local unit via the host mount
 * namespace, over SSH otherwise) with line-buffered stdout for the READY/RESULT
 * handshake of the fabric probe.
 */
class PythonNodeProcess {
  constructor(spark, script, extraArgs = [], signal = null) {
    this.spark = spark;
    this.buffer = "";
    this.lines = [];
    this.waiters = [];
    this.stderrText = "";
    this.signal = signal;
    const { file, args, env } = this._spawnSpec(script, extraArgs);
    this.proc = spawn(file, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");
    this.proc.stdout.on("data", (d) => this._onData(d));
    this.proc.stderr.on("data", (d) => {
      this.stderrText += d;
    });
    this.donePromise = new Promise((resolve) => {
      this.proc.on("close", (code) => resolve({ code, stderr: this.stderrText }));
      this.proc.on("error", (err) => resolve({ code: null, stderr: this.stderrText || String(err?.message || err) }));
    });
    if (signal) {
      if (signal.aborted) this.kill();
      else signal.addEventListener("abort", () => this.kill(), { once: true });
    }
    this.proc.stdin.end(script);
  }

  _spawnSpec(_script, extraArgs) {
    const spark = this.spark;
    if (spark.isLocal) {
      const mnt = hostMountNs();
      const argv = ["python3", "-u", "-", ...extraArgs];
      return mnt
        ? { file: "nsenter", args: [`--mount=${mnt}`, "--", ...argv], env: process.env }
        : { file: "python3", args: argv, env: process.env };
    }
    const spec = sshCommandSpec(spark, { remoteArgv: ["python3", "-u", "-", ...extraArgs], multiplex: false });
    return { file: spec.file, args: spec.args, env: spec.env };
  }

  _onData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      const waiter = this.waiters.shift();
      if (waiter) waiter(line);
      else this.lines.push(line);
    }
  }

  nextLine(timeoutMs) {
    if (this.lines.length) return Promise.resolve(this.lines.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for node output (stderr: ${this.stderrText.slice(0, 200)})`)), timeoutMs);
      timer.unref?.();
      this.waiters.push((line) => {
        clearTimeout(timer);
        resolve(line);
      });
    });
  }

  kill() {
    try {
      this.proc.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

function parseResultLine(line) {
  const m = /^RESULT\s+(\{.*\})$/.exec(line || "");
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

/** Trapezoid-integrate one node's (gpu+cpu) watts over the sample series. */
function integrateNodeWh(series, nodeId) {
  let wh = 0;
  let coveredMs = 0;
  for (let i = 1; i < series.length; i += 1) {
    const a = series[i - 1].nodes?.[nodeId]?.watts;
    const b = series[i].nodes?.[nodeId]?.watts;
    if (a == null || b == null) continue;
    const dtMs = series[i].t - series[i - 1].t;
    if (dtMs <= 0) continue;
    wh += ((a + b) / 2) * (dtMs / 3_600_000);
    coveredMs += dtMs;
  }
  return { wh: round2(wh), coveredMs };
}

function downsampleSeries(series, maxPoints = 240) {
  if (series.length <= maxPoints) return series;
  const step = Math.ceil(series.length / maxPoints);
  const out = [];
  for (let i = 0; i < series.length; i += step) out.push(series[i]);
  if (out[out.length - 1] !== series[series.length - 1]) out.push(series[series.length - 1]);
  return out;
}

export class ClusterBenchManager {
  constructor({
    historyPath = HISTORY_PATH,
    activePath = ACTIVE_PATH,
    getSpark = () => null,
    getSnapshot = () => null,
    streamRequest = runStreamingRequest,
    sampleMs = SAMPLE_MS,
    getTariff = () => null,
  } = {}) {
    this.historyPath = historyPath;
    this.activePath = activePath;
    this.getSpark = typeof getSpark === "function" ? getSpark : () => null;
    this.getSnapshot = typeof getSnapshot === "function" ? getSnapshot : () => null;
    this.streamRequest = typeof streamRequest === "function" ? streamRequest : runStreamingRequest;
    this.sampleMs = sampleMs;
    this.getTariff = typeof getTariff === "function" ? getTariff : () => null;
    /** @type {Map<string, object>} benchId → job */
    this.jobs = new Map();
    /** @type {object | null} the single active job */
    this.activeJob = null;
    /** @type {object[]} finished run records, newest first */
    this.history = [];
    /** @type {((kind: string, job: object) => void) | null} */
    this._onEvent = null;
    this._loadHistory();
    this._recoverInterrupted();
  }

  setEventSink(fn) {
    this._onEvent = typeof fn === "function" ? fn : null;
  }

  _emitFinished(job) {
    if (!this._onEvent) return;
    try {
      this._onEvent("cluster", job);
    } catch {
      /* event recording must never break the bench */
    }
  }

  activeCount() {
    return this.activeJob ? 1 : 0;
  }

  getActiveForSpark(sparkId) {
    return this.activeJob && this.activeJob.config.endpointSparkId === sparkId ? this.activeJob : null;
  }

  _loadHistory() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.historyPath, "utf8"));
      const runs = Array.isArray(raw) ? raw : raw?.runs;
      if (Array.isArray(runs)) this.history = runs.filter((r) => r && typeof r === "object");
    } catch {
      this.history = [];
    }
  }

  _saveHistory() {
    try {
      atomicWrite(this.historyPath, `${JSON.stringify({ runs: this.history }, null, 2)}\n`);
    } catch {
      /* persistence is best-effort; the run still reports live */
    }
  }

  _checkpointActive() {
    try {
      if (!this.activeJob) {
        atomicWrite(this.activePath, "{}\n");
        return;
      }
      const j = this.activeJob;
      atomicWrite(
        this.activePath,
        `${JSON.stringify({
          benchId: j.benchId,
          status: j.status,
          config: j.config,
          progress: j.progress,
          createdAt: j.createdAt,
          startedAt: j.startedAt,
        }, null, 2)}\n`
      );
    } catch {
      /* best-effort */
    }
  }

  _recoverInterrupted() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.activePath, "utf8"));
      if (raw && raw.benchId && raw.status === "running") {
        this.history.unshift({
          benchId: raw.benchId,
          status: "failed",
          error: "Interrupted by dashboard restart",
          createdAt: raw.createdAt ?? null,
          startedAt: raw.startedAt ?? null,
          finishedAt: Date.now(),
          config: raw.config ?? null,
          progress: raw.progress ?? null,
          results: null,
        });
        this.history = this.history.slice(0, HISTORY_LIMIT);
        this._saveHistory();
      }
    } catch {
      /* no checkpoint to recover */
    }
    try {
      atomicWrite(this.activePath, "{}\n");
    } catch {
      /* best-effort */
    }
  }

  /** Public view of a job: strips internal handles (abort controller, timer…). */
  publicJob(job) {
    if (!job) return job;
    return {
      benchId: job.benchId,
      status: job.status,
      sparkId: job.config?.endpointSparkId ?? null,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      config: job.config,
      progress: job.progress,
      results: job.results ?? null,
      error: job.error ?? null,
    };
  }

  get(benchId) {
    const job = this.jobs.get(benchId);
    if (job) return this.publicJob(job);
    const rec = this.history.find((r) => r.benchId === benchId);
    return rec ?? null;
  }

  listHistory() {
    return this.history.map((r) => ({
      benchId: r.benchId,
      status: r.status,
      createdAt: r.createdAt,
      finishedAt: r.finishedAt,
      config: r.config,
      error: r.error ?? null,
      headline: r.results
        ? {
            prefillTps: r.results.prefill?.prefillTps ?? null,
            peakDecodeTps: r.results.peakDecodeTps ?? null,
            totalCompletionTokens: r.results.totalCompletionTokens ?? null,
            energyWh: r.results.energy?.totalWh ?? null,
            fabricGbps: r.results.fabric?.length
              ? Math.max(...r.results.fabric.map((f) => f.gbps ?? 0))
              : null,
          }
        : null,
    }));
  }

  clearHistory() {
    this.history = [];
    this._saveHistory();
    return { success: true };
  }

  start(config = {}) {
    const nodeIds = [...new Set((Array.isArray(config.nodeIds) ? config.nodeIds : []).map(String))];
    if (nodeIds.length < 2) throw httpError(400, "Select at least two nodes for a cluster test");
    if (nodeIds.length > MAX_NODES) throw httpError(400, `A cluster test covers at most ${MAX_NODES} nodes`);
    for (const id of nodeIds) {
      if (!this.getSpark(id)) throw httpError(404, `Unknown node: ${id}`);
    }
    const endpointSparkId = String(config.endpointSparkId || nodeIds[0]);
    if (!nodeIds.includes(endpointSparkId)) {
      throw httpError(400, "The serving endpoint must be one of the selected nodes");
    }
    if (this.activeJob) throw httpError(409, "A cluster test is already running");

    const concurrencies = (Array.isArray(config.concurrencies) && config.concurrencies.length
      ? config.concurrencies
      : [1, 2, 4, 8]
    )
      .map((c) => Number(c))
      .filter((c) => ALLOWED_CONCURRENCIES.has(c));
    const preset = SCENARIO_PRESETS[config.preset] ? config.preset : null;
    const suiteSource =
      Array.isArray(config.suite) && config.suite.length ? config.suite : preset ? SCENARIO_PRESETS[preset] : SCENARIO_PRESETS.standard;
    const suite = [...new Set(suiteSource.filter((id) => SCENARIO_PRESETS.full.includes(id)))];
    const promptTokens = ALLOWED_PROMPT_TOKENS.has(Number(config.promptTokens)) ? Number(config.promptTokens) : 16384;
    const maxTokens = Math.min(2048, Math.max(64, Number(config.maxTokens) || 512));
    const temperature = Math.min(2, Math.max(0, Number(config.temperature ?? DEFAULT_TEMPERATURE)));

    const job = {
      benchId: randomUUID(),
      status: "running",
      error: null,
      createdAt: Date.now(),
      startedAt: Date.now(),
      finishedAt: null,
      config: {
        nodeIds,
        endpointSparkId,
        port: Number(config.port) || 0,
        modelId: config.modelId || null,
        promptTokens,
        maxTokens,
        concurrencies: concurrencies.length ? concurrencies : [1],
        temperature,
        suite,
        preset: preset || "custom",
        fabric: config.fabric !== false,
        fabricBytes: Number(config.fabricBytes) || FABRIC_BYTES,
        // Display-only recipe metadata when the endpoint is a detected
        // Podman/Docker LLM container (name/image/runtime/id from the list API).
        container:
          config.container && typeof config.container === "object"
            ? {
                name: String(config.container.name || ""),
                image: String(config.container.image || ""),
                runtime: String(config.container.runtime || ""),
                id: String(config.container.id || ""),
              }
            : null,
      },
      progress: { phase: "queued", message: "Queued…", elapsedMs: 0, currentConcurrency: null, live: null },
      results: null,
      _abort: new AbortController(),
      _series: [],
      _samples: [],
      _resolveTarget: typeof config.resolveTarget === "function" ? config.resolveTarget : null,
      _apiKey: config.apiKey || null,
      _host: config.host || null,
      _tls: Boolean(config.tls),
      _closeTarget: null,
      _sampler: null,
    };
    this.jobs.set(job.benchId, job);
    this.activeJob = job;
    this._checkpointActive();
    job._runPromise = this._runJob(job).catch(() => {
      /* _runJob records failures on the job itself */
    });
    return this.publicJob(job);
  }

  cancel(benchId) {
    const job = this.jobs.get(benchId);
    if (!job || job.status !== "running") return false;
    job._abort.abort();
    return true;
  }

  stop() {
    if (this.activeJob) this.activeJob._abort.abort();
    this._stopSampler(this.activeJob);
  }

  _stopSampler(job) {
    if (job && job._sampler) {
      clearInterval(job._sampler);
      job._sampler = null;
    }
  }

  _sampleAll(job) {
    const t = Date.now();
    const nodes = {};
    let fleetW = 0;
    let anyW = false;
    let fabricBps = 0;
    let anyRoce = false;
    let memUsedTotal = 0;
    let anyMem = false;
    for (const id of job.config.nodeIds) {
      const snap = this.getSnapshot(id);
      const gpuW = num(snap?.metrics?.gpu?.power?.draw);
      const cpuW = num(snap?.metrics?.cpu?.draw);
      const watts = gpuW != null && cpuW != null ? gpuW + cpuW : gpuW ?? cpuW;
      // Snapshot memory fields are MB on every collector path; store bytes.
      const memUsedRaw = num(snap?.metrics?.memory?.used) ?? num(snap?.metrics?.gpu?.vram?.used);
      const memTotalRaw = num(snap?.metrics?.memory?.total) ?? num(snap?.metrics?.gpu?.vram?.total);
      const memUsed = memUsedRaw != null ? memUsedRaw * 1024 * 1024 : null;
      const memTotal = memTotalRaw != null ? memTotalRaw * 1024 * 1024 : null;
      let roceBps = 0;
      let hasRoce = false;
      for (const d of snap?.metrics?.roce?.devices ?? []) {
        const rdmaTx = num(d.rdmaTxBps);
        const rdmaRx = num(d.rdmaRxBps);
        const rdma = rdmaTx != null || rdmaRx != null ? (rdmaTx ?? 0) + (rdmaRx ?? 0) : null;
        const netTx = num(d.txBps);
        const netRx = num(d.rxBps);
        const net = netTx != null || netRx != null ? (netTx ?? 0) + (netRx ?? 0) : null;
        // RDMA payload counters count verbs traffic; a TCP probe transfer
        // only moves the netdev counters, so fall back to those when idle.
        const devBps = rdma != null && rdma > 0 ? rdma : net;
        if (devBps != null) {
          roceBps += devBps;
          hasRoce = true;
        }
      }
      nodes[id] = { watts, memUsed, memTotal, roceBps: hasRoce ? roceBps : null };
      if (watts != null) {
        fleetW += watts;
        anyW = true;
      }
      if (hasRoce) {
        fabricBps += roceBps;
        anyRoce = true;
      }
      if (memUsed != null) {
        memUsedTotal += memUsed;
        anyMem = true;
      }
    }
    if (job._series.length < SERIES_MAX) {
      job._series.push({ t, watts: anyW ? fleetW : null, fabricBps: anyRoce ? fabricBps : null, memUsed: anyMem ? memUsedTotal : null, nodes });
    }
    job.progress.live = {
      fleetWatts: anyW ? fleetW : null,
      fabricBps: anyRoce ? fabricBps : null,
      memUsedTotal: anyMem ? memUsedTotal : null,
    };
    job.progress.elapsedMs = t - job.startedAt;
  }

  _startSampler(job) {
    this._stopSampler(job);
    this._sampleAll(job);
    job._sampler = setInterval(() => this._sampleAll(job), this.sampleMs);
    job._sampler.unref?.();
  }

  async _execOnNode(spark, command) {
    if (spark.isLocal) {
      const { stdout, code } = await spawnCollect("sh", ["-c", command], { timeoutMs: 15_000 });
      if (code !== 0) throw new Error(`local command failed (${code})`);
      return stdout;
    }
    return sshExec(spark, command, { timeoutMs: 15_000 });
  }

  /** IPv4 of a node's active CX7 netdev (first RDMA device with an address). */
  async _fabricIp(spark) {
    const snap = this.getSnapshot(spark.id);
    const devices = snap?.metrics?.roce?.devices ?? [];
    const dev = devices.find((d) => d.netdev && d.active) || devices.find((d) => d.netdev);
    if (!dev?.netdev || !NETDEV_RE.test(dev.netdev)) {
      throw new Error("no ConnectX interface with an address on this node");
    }
    const out = await this._execOnNode(spark, `ip -4 -o addr show dev ${dev.netdev}`);
    const m = /inet\s+(\d+\.\d+\.\d+\.\d+)\//.exec(out || "");
    if (!m) throw new Error(`no IPv4 address on ${dev.netdev}`);
    return { ip: m[1], netdev: dev.netdev, rateGbps: num(dev.rateGbps) };
  }

  /** One bulk transfer from→to over the CX7 IPs; returns achieved throughput. */
  async _fabricPair(fromSpark, toSpark, bytes, signal) {
    const from = await this._fabricIp(fromSpark);
    const to = await this._fabricIp(toSpark);
    const server = new PythonNodeProcess(toSpark, FABRIC_SERVER_SCRIPT, [], signal);
    try {
      const ready = await server.nextLine(20_000);
      const m = /READY\s+(\d+)/.exec(ready);
      if (!m) throw new Error(`fabric server did not start: ${ready}`);
      const port = m[1];
      const client = new PythonNodeProcess(fromSpark, FABRIC_CLIENT_SCRIPT, [to.ip, port, String(bytes)], signal);
      const [serverDone, clientDone] = await Promise.all([server.donePromise, client.donePromise]);
      const serverRes = parseResultLine(server.lines.join("\n")) || parseResultLine(server.buffer);
      const clientRes = parseResultLine(client.lines.join("\n")) || parseResultLine(client.buffer);
      const got = num(serverRes?.bytes) ?? num(clientRes?.bytes);
      const seconds = num(serverRes?.seconds) ?? num(clientRes?.seconds);
      if (!got || !seconds || seconds <= 0) {
        throw new Error(
          `transfer incomplete (server: ${serverDone.stderr.slice(0, 160) || serverRes?.bytes}; client: ${clientDone.stderr.slice(0, 160) || clientRes?.bytes})`
        );
      }
      return {
        from: fromSpark.id,
        to: toSpark.id,
        fromIp: from.ip,
        toIp: to.ip,
        netdev: from.netdev,
        linkRateGbps: from.rateGbps,
        bytes: got,
        seconds: round2(seconds),
        gbps: round2((got * 8) / seconds / 1e9),
        method: "python3 socket bulk transfer",
      };
    } finally {
      server.kill();
    }
  }

  _requestBody(job, prompt, maxTokens) {
    return applyThinkingFlags(
      {
        model: job.config.modelId || undefined,
        messages: [{ role: "user", content: prompt }],
        max_tokens: maxTokens,
        temperature: job.config.temperature,
        top_p: 1,
        stream: true,
      },
      job.config.modelId,
      true
    );
  }

  async _streamOnce(job, baseUrl, prompt, maxTokens, { collectContent = true, timeoutMs = PER_REQUEST_TIMEOUT_MS } = {}) {
    const ctrl = new AbortController();
    const onParentAbort = () => ctrl.abort();
    if (job._abort.signal.aborted) ctrl.abort();
    else job._abort.signal.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    try {
      if (ctrl.signal.aborted) throw new Error("aborted");
      const body = this._requestBody(job, prompt, maxTokens);
      return await this.streamRequest(`${baseUrl}/v1/chat/completions`, body, ctrl.signal, {
        collectContent,
        retryOnThinking400: true,
        thinking: true,
        apiKey: job._apiKey,
      });
    } finally {
      clearTimeout(timer);
      job._abort.signal.removeEventListener("abort", onParentAbort);
    }
  }

  async _runJob(job) {
    const signal = job._abort.signal;
    const cfg = job.config;
    const endpointSpark = this.getSpark(cfg.endpointSparkId);
    job._endpointName = endpointSpark?.name || cfg.endpointSparkId;
    let host = job._host || endpointSpark?.lanIp || null;
    let port = cfg.port || 0;
    let tls = job._tls;
    const fabric = [];
    let prefill = null;
    const waves = [];
    const scenarios = [];
    let totalCompletionTokens = 0;
    try {
      if (typeof job._resolveTarget === "function") {
        job.progress.phase = "connect";
        job.progress.message = "Connecting to the serving endpoint…";
        this._checkpointActive();
        const target = await job._resolveTarget({
          onStatus: (msg) => {
            if (typeof msg === "string" && msg) job.progress.message = msg;
            this._checkpointActive();
          },
          signal,
        });
        host = target?.host || host;
        port = Number.isInteger(target?.port) ? target.port : port;
        if (target?.tls != null) tls = Boolean(target.tls);
        job._closeTarget = typeof target?.close === "function" ? target.close : null;
      }
      const baseUrl = formatLlmBaseUrl({ host, port, tls });
      if (!host || !port) throw new Error("No serving endpoint could be resolved for the selected node");

      job.progress.phase = "warmup";
      job.progress.message = "Warming up the endpoint…";
      this._checkpointActive();
      const warm = await this._streamOnce(job, baseUrl, "Reply with the word ok.", 32, { collectContent: false });
      if (signal.aborted) throw new Error("Cancelled by user");
      if (warm?.error) throw new Error(`Endpoint warmup failed: ${warm.error}`);

      this._startSampler(job);
      this._checkpointActive();

      if (cfg.fabric) {
        job.progress.phase = "fabric";
        job.progress.message = "Probing ConnectX-7 fabric…";
        this._checkpointActive();
        const sparks = cfg.nodeIds.map((id) => this.getSpark(id));
        for (let i = 0; i < sparks.length; i += 1) {
          for (let j = 0; j < sparks.length; j += 1) {
            if (i === j || !sparks[i] || !sparks[j]) continue;
            if (signal.aborted) throw new Error("Cancelled by user");
            job.progress.message = `Fabric probe ${sparks[i].name || sparks[i].id} → ${sparks[j].name || sparks[j].id}…`;
            this._checkpointActive();
            try {
              fabric.push(await this._fabricPair(sparks[i], sparks[j], cfg.fabricBytes, signal));
            } catch (err) {
              fabric.push({
                from: sparks[i].id,
                to: sparks[j].id,
                gbps: null,
                bytes: null,
                seconds: null,
                method: "python3 socket bulk transfer",
                error: err?.message || String(err),
              });
            }
          }
        }
      }
      if (signal.aborted) throw new Error("Cancelled by user");

      job.progress.phase = "prefill";
      job.progress.message = `Prefill probe (${cfg.promptTokens} tokens)…`;
      this._checkpointActive();
      const prefillPrompt = buildContextPrompt(
        cfg.promptTokens,
        job.benchId,
        "After the filler, reply with one short sentence stating that the filler has ended."
      );
      const pre = await this._streamOnce(job, baseUrl, prefillPrompt, 128, { collectContent: true });
      if (signal.aborted) throw new Error("Cancelled by user");
      prefill = {
        promptTokens: Math.round(num(pre?.prefillTokens) || cfg.promptTokens),
        prefillTps: round2(num(pre?.prefillTps) || 0),
        ttftMs: round2(num(pre?.ttftMs) || 0),
        totalMs: round2(num(pre?.totalMs) || 0),
        completionTokens: Math.round(num(pre?.completionTokens) || 0),
        error: pre?.error ?? null,
      };
      job._samples.push({
        kind: "prefill",
        promptHead: prefillPrompt.slice(0, 300),
        promptTokens: prefill.promptTokens,
        output: String(pre?.content ?? pre?.answer ?? "").slice(0, 2000),
        completionTokens: prefill.completionTokens,
        ttftMs: prefill.ttftMs,
        decodeTps: 0,
        error: prefill.error,
      });
      totalCompletionTokens += prefill.completionTokens;

      job.progress.phase = "scenarios";
      const tariffInfo = this.getTariff();
      for (const id of cfg.suite) {
        const sc = SCENARIOS.find((s) => s.id === id);
        if (!sc) continue;
        if (signal.aborted) throw new Error("Cancelled by user");
        job.progress.message = `Scenario ${sc.id}…`;
        this._checkpointActive();
        const prompt = scenarioPrompt(sc, `${job.benchId}-${sc.id}`);
        const segStartT = Date.now();
        // Long contexts prefill for minutes at ~1-2k tok/s; scale the timeout
        // with the target size (capped at 1 h) instead of the wave default.
        const timeoutMs = Math.min(3_600_000, Math.max(PER_REQUEST_TIMEOUT_MS, sc.promptTokens * 2));
        const r = await this._streamOnce(job, baseUrl, prompt, sc.maxTokens, { collectContent: true, timeoutMs });
        if (signal.aborted) throw new Error("Cancelled by user");
        const slice = job._series.filter((p) => p.t >= segStartT && p.t <= Date.now());
        let energyWh = 0;
        for (const nid of cfg.nodeIds) energyWh += integrateNodeWh(slice, nid).wh;
        const cost = tariffInfo ? priceWindow(slice, tariffInfo.tariff, tariffInfo.timeZone) : null;
        const entry = {
          id: sc.id,
          kind: sc.kind,
          contextTokens: Math.round(num(r?.prefillTokens) || sc.promptTokens || 0),
          promptTokens: Math.round(num(r?.prefillTokens) || 0),
          completionTokens: Math.round(num(r?.completionTokens) || 0),
          cachedTokens: Math.round(num(r?.cachedPromptTokens) || 0),
          ttftMs: round2(num(r?.ttftMs) || 0),
          prefillTps: round2(num(r?.prefillTps) || 0),
          decodeTps: round2(num(r?.decodeTps) || 0),
          totalMs: round2(num(r?.totalMs) || 0),
          energyWh: round2(energyWh),
          costEur: cost == null ? null : Math.round(cost * 10000) / 10000,
          error: r?.error ?? null,
        };
        scenarios.push(entry);
        totalCompletionTokens += entry.completionTokens;
        job._samples.push({
          kind: `scenario:${sc.id}`,
          ...(prompt.length > 800 ? { promptHead: prompt.slice(0, 300) } : { prompt }),
          output: String(r?.content ?? r?.answer ?? "").slice(0, 2000),
          promptTokens: entry.promptTokens,
          completionTokens: entry.completionTokens,
          ttftMs: entry.ttftMs,
          decodeTps: entry.decodeTps,
          error: entry.error,
        });
        this._checkpointActive();
      }

      job.progress.phase = "decode";
      for (const c of cfg.concurrencies) {
        if (signal.aborted) throw new Error("Cancelled by user");
        job.progress.currentConcurrency = c;
        job.progress.message = `Decode wave ×${c}…`;
        this._checkpointActive();
        const prompts = pickDecodeBenchPrompts(c, "structured");
        const t0 = Date.now();
        const settled = await Promise.all(
          prompts.map(async (prompt) => {
            try {
              return await this._streamOnce(job, baseUrl, prompt, cfg.maxTokens, { collectContent: true });
            } catch (err) {
              return { error: err?.message || String(err) };
            }
          })
        );
        const ok = settled.filter((r) => r && !r.error && num(r.decodeTokens) > 0);
        const decodeList = ok.map((r) => num(r.decodeTps) || 0);
        const ttftList = ok.map((r) => num(r.ttftMs) || 0);
        const waveTokens = ok.reduce((s, r) => s + (num(r.completionTokens) || 0), 0);
        totalCompletionTokens += waveTokens;
        const firsts = ok.map((r) => r.tFirst).filter((v) => v != null);
        const lasts = ok.map((r) => r.tLast).filter((v) => v != null);
        const windowSec =
          firsts.length && lasts.length ? (Math.max(...lasts) - Math.min(...firsts)) / 1000 : 0;
        const decodeTokensTotal = ok.reduce((s, r) => s + (num(r.decodeTokens) || 0), 0);
        waves.push({
          concurrency: c,
          streamsOk: ok.length,
          streamsFailed: c - ok.length,
          meanDecodeTps: round2(mean(decodeList)),
          medianDecodeTps: round2(median(decodeList)),
          meanTtftMs: round2(mean(ttftList)),
          aggregateDecodeTps: windowSec > 0 ? round2(decodeTokensTotal / windowSec) : 0,
          totalCompletionTokens: waveTokens,
          durationMs: Date.now() - t0,
          error: ok.length ? null : settled.find((r) => r?.error)?.error || "all streams failed",
        });
        const sampleIdx = settled.findIndex((r) => r && !r.error);
        const sr = sampleIdx >= 0 ? settled[sampleIdx] : null;
        job._samples.push({
          kind: `decode x${c}`,
          prompt: prompts[sampleIdx >= 0 ? sampleIdx : 0] ?? "",
          output: String(sr?.content ?? sr?.answer ?? "").slice(0, 2000),
          promptTokens: Math.round(num(sr?.prefillTokens) || 0),
          completionTokens: Math.round(num(sr?.completionTokens) || 0),
          ttftMs: round2(num(sr?.ttftMs) || 0),
          decodeTps: round2(num(sr?.decodeTps) || 0),
          error: sr?.error ?? null,
        });
        this._checkpointActive();
      }

      job.progress.phase = "finishing";
      job.progress.message = "Finishing…";
      this._finish(job, { fabric, prefill, waves, scenarios, totalCompletionTokens }, null);
    } catch (err) {
      const cancelled = signal.aborted || /cancel/i.test(String(err?.message || ""));
      this._finish(
        job,
        { fabric, prefill, waves, scenarios, totalCompletionTokens },
        { status: cancelled ? "cancelled" : "failed", error: err?.message || String(err) }
      );
    } finally {
      this._stopSampler(job);
      try {
        job._closeTarget?.();
      } catch {
        /* tunnel already closed */
      }
      this.jobs.delete(job.benchId);
      if (this.activeJob === job) this.activeJob = null;
      this._checkpointActive();
    }
  }

  _finish(job, partial, failure) {
    const cfg = job.config;
    const series = downsampleSeries(job._series);
    const energyByNode = {};
    let totalWh = 0;
    let anyEnergy = false;
    for (const id of cfg.nodeIds) {
      const { wh, coveredMs } = integrateNodeWh(job._series, id);
      const snap = this.getSnapshot(id);
      const memTotalRaw = num(snap?.metrics?.memory?.total) ?? num(snap?.metrics?.gpu?.vram?.total);
      const memTotal = memTotalRaw != null ? memTotalRaw * 1024 * 1024 : null;
      let peakMem = null;
      for (const p of job._series) {
        const m = p.nodes?.[id]?.memUsed;
        if (m != null) peakMem = peakMem == null ? m : Math.max(peakMem, m);
      }
      energyByNode[id] = { wh: round2(wh), coveredMs, peakMemBytes: peakMem, memTotalBytes: memTotal };
      if (coveredMs > 0) {
        totalWh += wh;
        anyEnergy = true;
      }
    }
    const totalCompletionTokens = partial.totalCompletionTokens || 0;
    const peakDecodeTps = partial.waves.length
      ? Math.max(...partial.waves.map((w) => w.aggregateDecodeTps || 0))
      : 0;
    job.finishedAt = Date.now();
    job.status = failure ? failure.status : "completed";
    job.error = failure ? failure.error : null;
    job.progress.phase = "done";
    job.progress.elapsedMs = job.finishedAt - job.startedAt;
    job.results = {
      endpointSparkId: cfg.endpointSparkId,
      endpointName: job._endpointName || cfg.endpointSparkId,
      nodeIds: cfg.nodeIds,
      modelId: cfg.modelId || null,
      port: cfg.port || null,
      durationMs: job.finishedAt - job.startedAt,
      prefill: partial.prefill,
      waves: partial.waves,
      scenarios: partial.scenarios || [],
      costs: (() => {
        const ti = this.getTariff();
        if (!ti) return null;
        const total = priceWindow(job._series, ti.tariff, ti.timeZone);
        return {
          currency: ti.currency,
          totalEur: total == null ? null : Math.round(total * 10000) / 10000,
        };
      })(),
      peakDecodeTps: round2(peakDecodeTps),
      totalCompletionTokens,
      energy: anyEnergy
        ? {
            totalWh: round2(totalWh),
            byNode: energyByNode,
            whPer1kTokens: totalCompletionTokens > 0 ? round2((totalWh * 1000) / totalCompletionTokens) : null,
          }
        : null,
      fabric: partial.fabric,
      samples: job._samples,
      series,
    };
    const record = this.publicJob(job);
    this.history.unshift(record);
    this.history = this.history.slice(0, HISTORY_LIMIT);
    this._saveHistory();
    this._emitFinished(job);
  }
}

export { FABRIC_BYTES };
