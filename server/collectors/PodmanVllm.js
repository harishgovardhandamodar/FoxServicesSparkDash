/**
 * PodmanVllm — discover vLLM OpenAI-compatible servers running under Podman on a
 * unit, and resolve their published HTTP endpoints so the Decode, Prefill and
 * Quality benchmark managers can target them.
 *
 * The dashboard never needs the Podman socket or root: `podman ps` / `podman
 * inspect` run as the same SSH user (remote units) or service user (the local
 * unit) that already reads the rest of the unit's metrics. Where the dashboard
 * itself runs in a container without Podman (the Docker deployment), set
 * FOXDASH_PODMAN_SOCKET to the host's libpod API socket mounted into the
 * container and discovery uses that read-only API instead of the CLI — no
 * Podman binary or container storage needed locally. FOXDASH_DOCKER_SOCKET
 * additionally merges Docker containers into the same list (a bench target is
 * just the published HTTP port, so the runtime is only a label). Containers
 * are matched by image/command (vLLM), or by an explicit
 * `ai.foxdash.bench=vllm` label for custom images.
 *
 * Read-only. The module lists and probes; it never starts, stops or removes a
 * container.
 */

import { execFile } from "child_process";
import http from "node:http";
import { sshExec } from "./ssh.js";
import { llmProbeHost } from "./llmHost.js";
import { resolveLlmHttpTarget } from "./llmTunnel.js";

export const PODMAN_BIN = process.env.FOXDASH_PODMAN_BIN || "podman";
/**
 * Unix socket of the host's libpod API, for deployments where the dashboard
 * container has no Podman CLI (see header). Empty = CLI transport.
 */
export const PODMAN_SOCKET = process.env.FOXDASH_PODMAN_SOCKET || "";
/**
 * Unix socket of the host's Docker API. When set on a local unit, Docker
 * containers are merged into the same list (the bench target is just the
 * published HTTP port, so the runtime is only a label).
 */
export const DOCKER_SOCKET = process.env.FOXDASH_DOCKER_SOCKET || "";
/** Default listen port of a native (non-container) Ollama service. */
export const NATIVE_OLLAMA_PORT = 11434;
/** Libpod API version prefixes, newest first; a 404 falls through to the next. */
const PODMAN_API_BASES = ["v4.0.0", "v1.0.0"];
export const VLLM_CONTAINER_PORT = 8000;
const DEFAULT_TIMEOUT_MS = 10_000;
const INSPECT_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 2_000;
const MAX_CONTAINERS = 100;
const MAX_BUFFER = 8 * 1024 * 1024;

/** A Podman container name/id safe to pass back on a command line. */
export const CONTAINER_REF_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/**
 * Quote one argument for a POSIX shell (the remote side of SSH). Pure: the
 * result is embedded in a single-quoted word, so no expansion happens.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** @param {unknown} v @returns {string} */
function text(v) {
  return v == null ? "" : String(v);
}

/** @param {unknown} v @returns {string} */
function firstString(v) {
  if (Array.isArray(v)) return v.length ? text(v[0]) : "";
  return text(v);
}

/** @param {unknown} v @returns {number | null} */
function portNumber(v) {
  const n = typeof v === "number" ? v : parseInt(text(v), 10);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

/**
 * Run one Podman argv on a unit. Local units exec the binary directly (no shell
 * interpolation); remote units send a single-quoted command over the existing
 * SSH transport. `exec` is injectable for tests.
 *
 * @param {{ id?: string, name?: string, isLocal?: boolean } | null | undefined} spark
 * @param {string[]} args
 * @param {{ exec?: (ctx: { spark: object | null | undefined, args: string[], timeoutMs: number }) => Promise<string>,
 *           timeoutMs?: number, bin?: string }} [opts]
 * @returns {Promise<string>}
 */
export async function runPodman(spark, args, opts = {}) {
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const bin = opts.bin || PODMAN_BIN;
  try {
    if (typeof opts.exec === "function") {
      return await opts.exec({ spark, args: [...args], timeoutMs });
    }
    if (spark?.isLocal) {
      return await execFileText(bin, args, { timeoutMs });
    }
    return await sshExec(spark, [bin, ...args].map(shellQuote).join(" "), { timeoutMs });
  } catch (err) {
    throw podmanError(spark, err);
  }
}

/** @param {string} file @param {string[]} args @param {{ timeoutMs: number }} opts */
function execFileText(file, args, { timeoutMs }) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, maxBuffer: MAX_BUFFER, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err) {
          const detail = text(stderr || err.message).trim();
          const wrapped = new Error(detail || "command failed");
          // @ts-expect-error — carry the spawn code through for the caller.
          wrapped.code = err.code;
          reject(wrapped);
          return;
        }
        resolve(text(stdout));
      }
    );
  });
}

/** @param {object | null | undefined} spark @param {unknown} err */
function podmanError(spark, err) {
  const unit = spark?.name || spark?.id || "this unit";
  const message = err instanceof Error ? err.message : String(err);
  const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
  const unavailable =
    code === "ENOENT" ||
    code === "ECONNREFUSED" ||
    /not found|no such file|command not found|podman: not found/i.test(message);
  const wrapped = new Error(
    unavailable
      ? `Podman is not available on ${unit}. Install Podman on the unit (or set FOXDASH_PODMAN_BIN / FOXDASH_PODMAN_SOCKET) and make sure the dashboard user can run it.`
      : `Podman on ${unit}: ${message}`
  );
  // @ts-expect-error — route layer reads status.
  wrapped.status = unavailable ? 503 : 502;
  // @ts-expect-error — machine-readable reason.
  wrapped.code = unavailable ? "PODMAN_UNAVAILABLE" : "PODMAN_FAILED";
  return wrapped;
}

/**
 * One JSON GET over a libpod API unix socket. Rejects with `status` set on a
 * non-2xx answer so the caller can fall back to an older API version prefix.
 *
 * @param {string} socketPath
 * @param {string} path
 * @param {number} [timeoutMs]
 * @returns {Promise<any>}
 */
export function socketJsonRequest(socketPath, path, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const budget =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, path, method: "GET", headers: { Accept: "application/json" } },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > MAX_BUFFER) {
            req.destroy(new Error("Podman API response too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode || 0;
          if (status < 200 || status >= 300) {
            const err = new Error(`Podman API HTTP ${status} for ${path}: ${body.slice(0, 200)}`);
            // @ts-expect-error — caller falls back on 404.
            err.status = status;
            reject(err);
            return;
          }
          if (!body.trim()) {
            resolve(null);
            return;
          }
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.setTimeout(budget, () => {
      const err = new Error("Podman API request timed out");
      // @ts-expect-error — carry the timeout code through for the caller.
      err.code = "ETIMEDOUT";
      req.destroy(err);
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * Adapt one libpod API container-list object to the `podman ps --format json`
 * row shape the rest of this module parses. The field spellings already mostly
 * line up; this only fills the gaps (single Name, missing Names array).
 *
 * @param {Record<string, unknown>} row
 * @returns {Record<string, unknown>}
 */
export function apiRowToPsRow(row) {
  if (!row || typeof row !== "object") return row;
  return {
    Id: containerId(row),
    Names: Array.isArray(row.Names) ? row.Names : row.Name ? [row.Name] : [],
    Image: containerImage(row),
    Command: row.Command ?? row.Cmd ?? "",
    State: text(row.State),
    Status: text(row.Status),
    Ports: row.Ports,
    Labels: labelsOf(row.Labels ?? row.labels),
    CreatedAt: text(row.Created ?? row.CreatedAt),
  };
}

/**
 * List + inspect over the libpod API socket (the no-CLI transport). Inspect is
 * best-effort enrichment, exactly as on the CLI path.
 *
 * @param {string} socketPath
 * @param {{ timeoutMs?: number, apiRequest?: (socketPath: string, path: string, timeoutMs: number) => Promise<any> }} [opts]
 * @returns {Promise<{ rows: Record<string, unknown>[], inspected: Map<string, Record<string, unknown>> }>}
 */
async function listViaSocket(socketPath, opts = {}) {
  const apiRequest = opts.apiRequest || socketJsonRequest;
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  /** @type {unknown} */
  let lastError = null;
  for (const base of PODMAN_API_BASES) {
    try {
      const data = await apiRequest(
        socketPath,
        `/${base}/libpod/containers/json?all=true`,
        timeoutMs
      );
      const rows = (Array.isArray(data) ? data : [])
        .map(apiRowToPsRow)
        .filter((row) => containerKind(row) !== null)
        .slice(0, MAX_CONTAINERS);
      /** @type {Map<string, Record<string, unknown>>} */
      const inspected = new Map();
      await Promise.all(
        rows.map(async (row) => {
          const id = containerId(row);
          if (!id || !CONTAINER_REF_RE.test(id)) return;
          try {
            const doc = await apiRequest(
              socketPath,
              `/${base}/libpod/containers/${encodeURIComponent(id)}/json`,
              INSPECT_TIMEOUT_MS
            );
            if (doc && typeof doc === "object") inspected.set(id, doc);
          } catch {
            /* enrichment only */
          }
        })
      );
      return { rows, inspected };
    } catch (err) {
      lastError = err;
      const status = err && typeof err === "object" && "status" in err ? Number(err.status) : NaN;
      if (status !== 404) throw err;
      /* try the next API version prefix */
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Podman API socket did not answer");
}

/**
 * Adapt one Docker API container-list object to the same ps-row shape. Docker's
 * list already uses Id/Names/Image/State/Status/Labels; its Ports entries use
 * PrivatePort/PublicPort/IP/Type, which `onePort` reads.
 *
 * @param {Record<string, unknown>} row
 * @returns {Record<string, unknown>}
 */
export function dockerRowToPsRow(row) {
  return apiRowToPsRow(row);
}

/**
 * List + inspect over the Docker API socket, mirroring `listViaSocket`.
 *
 * @param {string} socketPath
 * @param {{ timeoutMs?: number, apiRequest?: (socketPath: string, path: string, timeoutMs: number) => Promise<any> }} [opts]
 * @returns {Promise<{ rows: Record<string, unknown>[], inspected: Map<string, Record<string, unknown>> }>}
 */
async function listViaDockerSocket(socketPath, opts = {}) {
  const apiRequest = opts.apiRequest || socketJsonRequest;
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const data = await apiRequest(socketPath, `/containers/json?all=true`, timeoutMs);
  const rows = (Array.isArray(data) ? data : [])
    .map(dockerRowToPsRow)
    .filter((row) => containerKind(row) !== null)
    .slice(0, MAX_CONTAINERS);
  /** @type {Map<string, Record<string, unknown>>} */
  const inspected = new Map();
  await Promise.all(
    rows.map(async (row) => {
      const id = containerId(row);
      if (!id || !CONTAINER_REF_RE.test(id)) return;
      try {
        const doc = await apiRequest(
          socketPath,
          `/containers/${encodeURIComponent(id)}/json`,
          INSPECT_TIMEOUT_MS
        );
        if (doc && typeof doc === "object") inspected.set(id, doc);
      } catch {
        /* enrichment only */
      }
    })
  );
  return { rows, inspected };
}

/**
 * Docker discovery on a REMOTE unit through its API socket over SSH:
 * `curl --unix-socket /var/run/docker.sock` rides the normal SSH session, so
 * no local socket mount or A→dashboard path is needed. The socket API keeps
 * answering even when the `docker ps` CLI fails on a broken container record
 * (rw-layer snapshot errors), which is why this prefers the API over the CLI.
 * Falls back to running-only listing when the all-containers query fails.
 *
 * @param {object} spark
 * @param {{ exec?: Function, timeoutMs?: number }} [opts]
 * @returns {Promise<{ rows: Record<string, unknown>[], inspected: Map<string, Record<string, unknown>> }>}
 */
async function listViaRemoteDocker(spark, { exec, timeoutMs } = {}) {
  const curl = (path) =>
    runPodman(
      spark,
      ["-s", "--unix-socket", "/var/run/docker.sock", `http://localhost${path}`],
      { exec, bin: "curl", timeoutMs }
    );
  let data;
  try {
    data = parsePodmanJson(await curl("/containers/json?all=true"));
  } catch {
    data = parsePodmanJson(await curl("/containers/json?all=false"));
  }
  const rows = data
    .map(dockerRowToPsRow)
    .filter((row) => containerKind(row) !== null)
    .slice(0, MAX_CONTAINERS);
  /** @type {Map<string, Record<string, unknown>>} */
  const inspected = new Map();
  await Promise.all(
    rows.map(async (row) => {
      const id = containerId(row);
      if (!id || !CONTAINER_REF_RE.test(id)) return;
      try {
        const doc = JSON.parse(await curl(`/containers/${encodeURIComponent(id)}/json`));
        if (doc && typeof doc === "object") inspected.set(id, doc);
      } catch {
        /* enrichment only */
      }
    })
  );
  return { rows, inspected };
}

/**
 * Parse `podman ... --format json` output. Podman emits a JSON array; older
 * versions and some wrappers emit one JSON object per line. Both are accepted,
 * as is a single object.
 *
 * @param {unknown} output
 * @returns {Record<string, unknown>[]}
 */
export function parsePodmanJson(output) {
  const raw = text(output).trim();
  if (!raw) return [];
  try {
    const data = JSON.parse(raw);
    if (Array.isArray(data)) return data.filter((v) => v && typeof v === "object");
    if (data && typeof data === "object") return [data];
  } catch {
    /* fall through to JSON lines */
  }
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value === "object") rows.push(value);
    } catch {
      /* skip a banner line */
    }
  }
  return rows;
}

/** @param {Record<string, unknown>} raw @returns {string} */
export function containerId(raw) {
  return text(raw.Id ?? raw.ID ?? raw.ContainerID ?? raw.containerId);
}

/** @param {Record<string, unknown>} raw @returns {string} */
export function containerName(raw) {
  const name = firstString(raw.Names ?? raw.Name ?? raw.name);
  return name.replace(/^\//, "");
}

/** @param {Record<string, unknown>} raw @returns {string} */
export function containerImage(raw) {
  return text(raw.Image ?? raw.ImageName ?? raw.image);
}

/** @param {Record<string, unknown>} raw @returns {string} */
export function containerCommand(raw) {
  const command = raw.Command ?? raw.Cmd ?? raw.command;
  if (Array.isArray(command)) return command.map(text).join(" ");
  return text(command);
}

/**
 * Labels as a plain object. Podman reports an object from `inspect` and a
 * string array ("k=v") from some `ps` versions.
 *
 * @param {unknown} raw
 * @returns {Record<string, string>}
 */
export function labelsOf(raw) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!raw) return out;
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const s = text(entry);
      const at = s.indexOf("=");
      if (at > 0) out[s.slice(0, at)] = s.slice(at + 1);
    }
    return out;
  }
  if (typeof raw === "object") {
    for (const [key, value] of Object.entries(raw)) out[key] = text(value);
  }
  return out;
}

/**
 * @param {Record<string, unknown>} raw
 * @returns {string} lower-case text used for vLLM detection
 */
function detectionText(raw) {
  const labels = labelsOf(raw.Labels ?? raw.labels);
  return [
    containerImage(raw),
    containerCommand(raw),
    containerName(raw),
    ...Object.values(labels),
  ]
    .join(" ")
    .toLowerCase();
}

/**
 * True when a container is (or declares itself) a vLLM server. The label is an
 * escape hatch for custom images; otherwise the image/command has to say vLLM.
 *
 * @param {Record<string, unknown>} raw
 * @returns {boolean}
 */
export function looksLikeVllm(raw) {
  const labels = labelsOf(raw.Labels ?? raw.labels);
  const declared = labels["ai.foxdash.bench"] ?? labels["foxdash.bench"];
  if (declared && /vllm/i.test(declared)) return true;
  const haystack = detectionText(raw);
  if (!haystack) return false;
  if (/vllm/i.test(haystack)) return true;
  // A custom image running the vLLM OpenAI server with an explicit model.
  return /api_server|vllm\s+serve/.test(haystack) && /--model\b|model=/.test(haystack);
}

/**
 * True when a container is (or declares itself) an Ollama server. Ollama's
 * image is `ollama/ollama` and its server command is `ollama serve`; both say
 * so in the image/command text the same way vLLM does. The bench target is
 * the same published HTTP port (Ollama serves an OpenAI-compatible API).
 *
 * @param {Record<string, unknown>} raw
 * @returns {boolean}
 */
export function looksLikeOllama(raw) {
  const labels = labelsOf(raw?.Labels ?? raw?.labels);
  const declared = labels["ai.foxdash.bench"] ?? labels["foxdash.bench"];
  if (declared && /ollama/i.test(declared)) return true;
  const haystack = detectionText(raw);
  return /ollama/i.test(haystack);
}

/**
 * Which LLM server a container row most likely is, or null when neither
 * vLLM nor Ollama matches. vLLM wins ties (its detection is the more specific
 * of the two for shared words like a proxy's name).
 *
 * @param {Record<string, unknown>} raw
 * @returns {"vllm" | "ollama" | null}
 */
export function containerKind(raw) {
  if (looksLikeVllm(raw)) return "vllm";
  if (looksLikeOllama(raw)) return "ollama";
  return null;
}

/**
 * Normalise one published-port record from `ps`, `inspect` or a formatted
 * string. Keys differ across Podman versions (`container_port` vs
 * `ContainerPort`), so every spelling is read.
 *
 * @param {Record<string, unknown>} raw
 * @returns {{ containerPort: number | null, hostPort: number | null, hostIp: string, protocol: string } | null}
 */
function onePort(raw) {
  if (!raw || typeof raw !== "object") return null;
  const containerPort = portNumber(
    raw.container_port ?? raw.ContainerPort ?? raw.containerPort ?? raw.PrivatePort ?? raw.port
  );
  const hostPort = portNumber(
    raw.host_port ?? raw.HostPort ?? raw.hostPort ?? raw.PublicPort
  );
  const hostIp = text(raw.host_ip ?? raw.HostIp ?? raw.hostIP ?? raw.hostIp ?? raw.IP ?? raw.ip);
  const protocol = text(raw.protocol ?? raw.Protocol ?? raw.Type ?? "tcp").toLowerCase() || "tcp";
  if (containerPort == null && hostPort == null) return null;
  return { containerPort, hostPort, hostIp, protocol };
}

/**
 * Published ports from the `ps` JSON `Ports` field (array or string).
 *
 * @param {unknown} raw
 * @returns {{ containerPort: number | null, hostPort: number | null, hostIp: string, protocol: string }[]}
 */
export function parsePsPorts(raw) {
  if (Array.isArray(raw)) {
    return raw.map(onePort).filter((p) => p != null);
  }
  const s = text(raw).trim();
  if (!s) return [];
  /** @type {{ containerPort: number | null, hostPort: number | null, hostIp: string, protocol: string }[]} */
  const out = [];
  // 0.0.0.0:8000->8000/tcp, [::]:8000->8000/tcp, 8000/tcp
  const re = /(?:(?:\[[^\]]+\]|[^\s,:]+):)?(\d+)(?:->(\d+)\/(tcp|udp|sctp))?/gi;
  for (const match of s.matchAll(re)) {
    const first = portNumber(match[1]);
    const second = portNumber(match[2]);
    const protocol = (match[3] || "tcp").toLowerCase();
    if (match[2]) out.push({ containerPort: second, hostPort: first, hostIp: "", protocol });
    else out.push({ containerPort: first, hostPort: null, hostIp: "", protocol });
  }
  return out;
}

/**
 * Published ports from an `inspect` document (`NetworkSettings.Ports` or
 * `HostConfig.PortBindings`). Keys are "8000/tcp".
 *
 * @param {Record<string, unknown> | null | undefined} inspect
 * @returns {{ containerPort: number | null, hostPort: number | null, hostIp: string, protocol: string }[]}
 */
export function parseInspectPorts(inspect) {
  if (!inspect || typeof inspect !== "object") return [];
  /** @type {Record<string, unknown> | null} */
  const network = /** @type {any} */ (inspect.NetworkSettings) || null;
  /** @type {Record<string, unknown> | null} */
  const host = /** @type {any} */ (inspect.HostConfig) || null;
  const maps = [network?.Ports, host?.PortBindings];
  /** @type {{ containerPort: number | null, hostPort: number | null, hostIp: string, protocol: string }[]} */
  const out = [];
  for (const map of maps) {
    if (!map || typeof map !== "object") continue;
    for (const [key, value] of Object.entries(map)) {
      const match = /^(\d+)\/(tcp|udp|sctp)$/i.exec(key);
      if (!match) continue;
      const containerPort = portNumber(match[1]);
      const protocol = match[2].toLowerCase();
      if (value == null) {
        out.push({ containerPort, hostPort: null, hostIp: "", protocol });
        continue;
      }
      if (Array.isArray(value)) {
        if (value.length === 0) {
          out.push({ containerPort, hostPort: null, hostIp: "", protocol });
        }
        for (const bind of value) {
          const p = onePort(bind);
          if (p) out.push({ ...p, containerPort: p.containerPort ?? containerPort, protocol });
        }
      }
    }
  }
  return out;
}

/**
 * Pick the HTTP port to benchmark. Container port 8000 wins when it is
 * published; otherwise the first TCP mapping. Host networking (no published
 * port) falls back to the container port.
 *
 * @param {{ containerPort: number | null, hostPort: number | null, hostIp: string, protocol: string }[]} ports
 * @param {{ hostNetwork?: boolean, containerPort?: number | null }} [opts]
 * @returns {{ containerPort: number, hostPort: number, hostIp: string } | null}
 */
export function pickServedPort(ports, opts = {}) {
  const tcp = ports.filter((p) => p.protocol === "tcp" && p.containerPort != null);
  const preferred =
    tcp.find((p) => p.containerPort === VLLM_CONTAINER_PORT && p.hostPort != null) ||
    tcp.find((p) => p.containerPort === VLLM_CONTAINER_PORT) ||
    tcp.find((p) => p.hostPort != null) ||
    tcp[0];
  if (preferred) {
    const containerPort = preferred.containerPort ?? VLLM_CONTAINER_PORT;
    const hostPort = preferred.hostPort ?? containerPort;
    return { containerPort, hostPort, hostIp: preferred.hostIp };
  }
  const fallback = portNumber(opts.containerPort) ?? VLLM_CONTAINER_PORT;
  if (opts.hostNetwork) return { containerPort: fallback, hostPort: fallback, hostIp: "" };
  return null;
}

/**
 * Read a `--flag value` / `--flag=value` from a command line. Quoted values are
 * accepted; the first match wins.
 *
 * @param {string} command
 * @param {string} flag
 * @returns {string | null}
 */
export function commandFlag(command, flag) {
  const values = commandFlagValues(command, flag);
  return values.length ? values[0] : null;
}

/**
 * Every value given for one flag, in order. The ps row and the inspect
 * document describe the same argv twice (once whole, once split), so a flag
 * can appear twice with different spellings — `--max-model-len auto` in one
 * and a number in the other; callers pick the spelling they need.
 *
 * @param {string} command
 * @param {string} flag
 * @returns {string[]}
 */
export function commandFlagValues(command, flag) {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `(?:^|\\s)${escaped}(?:=(?:"([^"]*)"|'([^']*)'|(\\S+))|\\s+(?:"([^"]*)"|'([^']*)'|(\\S+)))`,
    "gi"
  );
  /** @type {string[]} */
  const out = [];
  for (const match of text(command).matchAll(re)) {
    const value = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6] ?? "";
    if (value) out.push(value);
  }
  return out;
}

/**
 * The positional model in a `vllm serve <model> ...` command line, or null
 * when the token after `serve` is a flag (scripts that pass --model instead).
 *
 * @param {string} command
 * @returns {string | null}
 */
export function servePositionalModel(command) {
  const match = /(?:^|\s)serve\s+(?:"([^"\s]+)"|'([^'\s]+)'|([^\s-][^\s]*))/.exec(text(command));
  if (!match) return null;
  return match[1] || match[2] || match[3] || null;
}

/**
 * Model id, served name, context length and listen port advertised by the
 * container's command line and environment.
 *
 * @param {{ command?: string, env?: string[], inspect?: Record<string, unknown> | null }} input
 * @returns {{ model: string | null, servedModelName: string | null, maxModelLen: number | null, containerPort: number | null }}
 */
export function extractVllmArgs(input) {
  const command = text(input.command);
  /** @type {Record<string, string>} */
  const env = {};
  const rawEnv = input.inspect?.Config && /** @type {any} */ (input.inspect.Config)?.Env;
  const envRows = Array.isArray(rawEnv) ? rawEnv : Array.isArray(input.env) ? input.env : [];
  for (const row of envRows) {
    const s = text(row);
    const at = s.indexOf("=");
    if (at > 0) env[s.slice(0, at)] = s.slice(at + 1);
  }
  const model =
    commandFlag(command, "--model") ||
    commandFlag(command, "--model-path") ||
    // `vllm serve <model>`: the model is the positional right after `serve`
    // (the vllm-openai images set ENTRYPOINT ["vllm", "serve"]).
    servePositionalModel(command) ||
    env.MODEL ||
    env.MODEL_ID ||
    env.HF_MODEL ||
    env.VLLM_MODEL ||
    null;
  const servedModelName =
    commandFlag(command, "--served-model-name") || env.SERVED_MODEL_NAME || null;
  const maxCandidates = commandFlagValues(command, "--max-model-len");
  const rawMax =
    maxCandidates.find((value) => /^\d+$/.test(value)) ||
    maxCandidates[0] ||
    env.MAX_MODEL_LEN ||
    "";
  const maxModelLen = /^\d+$/.test(rawMax) ? parseInt(rawMax, 10) : null;
  const containerPort = portNumber(commandFlag(command, "--port") || env.VLLM_PORT || env.PORT);
  return { model, servedModelName, maxModelLen, containerPort };
}

/**
 * Merge a `ps` row with its optional `inspect` document into the shape the API
 * returns.
 *
 * @param {Record<string, unknown>} raw
 * @param {Record<string, unknown> | null | undefined} inspect
 * @param {string} [runtime] container runtime the row came from ("podman" | "docker")
 * @returns {Record<string, any>}
 */
export function normalizeContainer(raw, inspect = null, runtime = "podman") {
  const id = containerId(raw) || text(inspect?.Id ?? inspect?.ID);
  const inspectConfig = /** @type {any} */ (inspect?.Config) || {};
  const labels = { ...labelsOf(raw.Labels ?? raw.labels), ...labelsOf(inspectConfig.Labels) };
  const psCommand = containerCommand(raw);
  const inspectCommand = [
    ...(Array.isArray(inspectConfig.Entrypoint) ? inspectConfig.Entrypoint.map(text) : []),
    ...(Array.isArray(inspectConfig.Cmd) ? inspectConfig.Cmd.map(text) : []),
  ].join(" ");
  const command = [psCommand, inspectCommand].filter(Boolean).join(" ").trim();
  const state = text(raw.State ?? /** @type {any} */ (inspect?.State)?.Status ?? "").toLowerCase();
  const running =
    state === "running" ||
    raw.State === "running" ||
    /** @type {any} */ (inspect?.State)?.Running === true;
  const networkMode = text(/** @type {any} */ (inspect?.HostConfig)?.NetworkMode).toLowerCase();
  const env = Array.isArray(inspectConfig.Env) ? inspectConfig.Env.map(text) : [];
  const args = extractVllmArgs({ command, env, inspect });
  const ports = [
    ...parseInspectPorts(inspect),
    ...parsePsPorts(raw.Ports ?? raw.PortsString ?? raw.PortsHuman),
  ];
  const served = pickServedPort(ports, {
    hostNetwork: networkMode === "host",
    containerPort: args.containerPort,
  });
  const image = containerImage(raw) || text(inspectConfig.Image);
  const kind =
    containerKind({
      Image: image,
      Command: command,
      Names: [containerName(raw) || text(inspect?.Name)],
      Labels: labels,
    }) ?? "vllm";
  return {
    id,
    runtime,
    kind,
    shortId: id.slice(0, 12),
    name: containerName(raw) || text(inspect?.Name).replace(/^\//, "") || id.slice(0, 12),
    image,
    command,
    state: state || (running ? "running" : "unknown"),
    running,
    status: text(raw.Status),
    createdAt: text(raw.CreatedAt ?? raw.Created),
    networkMode: networkMode || null,
    labels,
    model: args.model,
    servedModelName: args.servedModelName,
    servedModel: args.servedModelName || args.model,
    contextLength: args.maxModelLen,
    containerPort: served?.containerPort ?? args.containerPort ?? null,
    hostPort: served?.hostPort ?? null,
    hostIp: served?.hostIp || null,
    models: [],
    modelIds: [],
    endpointAvailable: null,
    endpointError: null,
  };
}

/**
 * Probe a running container's OpenAI `/v1/models` through the target that the
 * bench runner will use (loopback locally, LAN/SSH tunnel remotely).
 *
 * @param {object} spark
 * @param {Record<string, any>} container
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [opts]
 * @returns {Promise<{ available: boolean, models: { id: string, maxModelLen: number | null }[], modelIds: string[], contextLength: number | null, error: string | null }>}
 */
export async function probeContainer(spark, container, opts = {}) {
  const port = Number(container?.hostPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      available: false,
      models: [],
      modelIds: [],
      contextLength: null,
      error: "The container publishes no TCP port to reach.",
    };
  }
  let resolved;
  try {
    resolved = await resolveLlmHttpTarget(spark, port);
    return await probeModels({
      host: resolved.host,
      port: resolved.port,
      timeoutMs: opts.timeoutMs,
      fetchImpl: opts.fetchImpl,
    });
  } catch (err) {
    return {
      available: false,
      models: [],
      modelIds: [],
      contextLength: null,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    resolved?.close?.();
  }
}

/**
 * Read the model list from an OpenAI-compatible endpoint.
 *
 * @param {{ host: string, port: number, timeoutMs?: number, fetchImpl?: typeof fetch }} opts
 * @returns {Promise<{ available: boolean, models: { id: string, maxModelLen: number | null }[], modelIds: string[], contextLength: number | null, error: string | null }>}
 */
export async function probeModels(opts) {
  const fetchImpl = opts.fetchImpl || fetch;
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : PROBE_TIMEOUT_MS;
  const host = text(opts.host);
  const port = portNumber(opts.port);
  if (!host || port == null) {
    return {
      available: false,
      models: [],
      modelIds: [],
      contextLength: null,
      error: "No reachable host/port for this container.",
    };
  }
  try {
    const res = await fetchImpl(`http://${host}:${port}/v1/models`, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      return {
        available: false,
        models: [],
        modelIds: [],
        contextLength: null,
        error: `HTTP ${res.status} from /v1/models`,
      };
    }
    const body = await res.json();
    const data = Array.isArray(body?.data) ? body.data : [];
    const models = data
      .filter((m) => m && typeof m.id === "string" && m.id.trim())
      .map((m) => ({
        id: m.id,
        maxModelLen: portNumber(m.max_model_len) ?? portNumber(m.maxModelLen),
      }));
    const contextLength =
      models.find((m) => m.maxModelLen != null)?.maxModelLen ?? null;
    return {
      available: true,
      models,
      modelIds: models.map((m) => m.id),
      contextLength,
      error: null,
    };
  } catch (err) {
    return {
      available: false,
      models: [],
      modelIds: [],
      contextLength: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * A native (non-container) Ollama service on the dashboard host, as a
 * synthetic container entry so the same list/bench flow covers it. Ollama's
 * common install is a systemd service on loopback 11434 — invisible to both
 * container runtimes. Local unit only; set FOXDASH_NATIVE_OLLAMA=0 to skip
 * the probe. Models come from the same /v1/models probe the containers use
 * (Ollama lists what has been pulled there).
 *
 * @param {{ fetchImpl?: typeof fetch }} [opts]
 * @returns {Promise<Record<string, any> | null>}
 */
async function nativeOllamaContainer(opts = {}) {
  const off = ["0", "false", "no", "off"].includes(
    String(process.env.FOXDASH_NATIVE_OLLAMA || "").trim().toLowerCase()
  );
  if (off) return null;
  const probe = await probeModels({
    host: "127.0.0.1",
    port: NATIVE_OLLAMA_PORT,
    timeoutMs: PROBE_TIMEOUT_MS,
    fetchImpl: opts.fetchImpl,
  });
  if (!probe.available) return null;
  return {
    id: "ollama-native",
    runtime: "native",
    kind: "ollama",
    shortId: "ollama-native",
    name: "ollama-native",
    image: "ollama (native)",
    command: "ollama serve",
    state: "running",
    running: true,
    status: "native service",
    createdAt: "",
    networkMode: null,
    labels: {},
    model: probe.modelIds[0] ?? null,
    servedModelName: null,
    servedModel: probe.modelIds[0] ?? null,
    contextLength: probe.contextLength,
    containerPort: NATIVE_OLLAMA_PORT,
    hostPort: NATIVE_OLLAMA_PORT,
    hostIp: "127.0.0.1",
    models: probe.models,
    modelIds: probe.modelIds,
    endpointAvailable: true,
    endpointError: null,
  };
}

/**
 * List vLLM containers on a unit. Read-only, one `podman ps` plus one
 * `podman inspect` for the candidates (or the equivalent libpod API calls
 * when FOXDASH_PODMAN_SOCKET is set on a local unit). When
 * FOXDASH_DOCKER_SOCKET is also set, Docker containers merge into the same
 * list. Probing is opt-in (the list route leaves it off so a poll stays cheap).
 *
 * @param {object} spark
 * @param {{ exec?: Function, socketPath?: string, dockerSocketPath?: string, apiRequest?: Function, probe?: boolean, timeoutMs?: number, fetchImpl?: typeof fetch }} [opts]
 * @returns {Promise<{ available: boolean, containers: Record<string, any>[], error: string | null }>}
 */
export async function listVllmContainers(spark, opts = {}) {
  const socketPath =
    typeof opts.socketPath === "string" && opts.socketPath ? opts.socketPath : PODMAN_SOCKET;
  const dockerSocketPath =
    typeof opts.dockerSocketPath === "string" && opts.dockerSocketPath
      ? opts.dockerSocketPath
      : DOCKER_SOCKET;
  const useSocket = !opts.exec && Boolean(spark?.isLocal) && Boolean(socketPath);
  const useDocker = !opts.exec && Boolean(spark?.isLocal) && Boolean(dockerSocketPath);
  // Native Ollama discovery is on by default for the local unit, but stays out
  // of injected-transport calls (tests pass exec/apiRequest/socketPath) unless
  // explicitly requested, so unit tests never probe a real loopback service.
  const wantNative =
    Boolean(spark?.isLocal) &&
    (opts.nativeOllama === true ||
      (opts.nativeOllama !== false &&
        !opts.exec &&
        !opts.apiRequest &&
        !opts.socketPath &&
        !opts.dockerSocketPath));

  /** @type {{ row: Record<string, unknown>, inspect: Record<string, unknown> | null, runtime: string }[]} */
  const entries = [];
  /** @type {unknown[]} */
  const failures = [];
  let anyTransportOk = false;
  let dockerFailure = null;

  try {
    if (useSocket) {
      const viaSocket = await listViaSocket(socketPath, {
        timeoutMs: opts.timeoutMs,
        apiRequest: opts.apiRequest,
      });
      for (const row of viaSocket.rows) {
        entries.push({
          row,
          inspect: viaSocket.inspected.get(containerId(row)) ?? null,
          runtime: "podman",
        });
      }
    } else {
      const psText = await runPodman(spark, ["ps", "-a", "--format", "json"], {
        exec: opts.exec,
        timeoutMs: opts.timeoutMs,
      });
      const rows = parsePodmanJson(psText).filter((row) => containerKind(row) !== null).slice(0, MAX_CONTAINERS);
      /** @type {Map<string, Record<string, unknown>>} */
      const inspected = new Map();
      const ids = rows
        .map((row) => containerId(row))
        .filter((id) => id && CONTAINER_REF_RE.test(id));
      if (ids.length) {
        try {
          const inspectText = await runPodman(
            spark,
            ["inspect", "--type", "container", ...ids],
            { exec: opts.exec, timeoutMs: INSPECT_TIMEOUT_MS }
          );
          for (const doc of parsePodmanJson(inspectText)) {
            const id = text(doc.Id ?? doc.ID);
            if (id) inspected.set(id, doc);
          }
        } catch {
          // Inspect only enriches the ps row (model, network mode, port bindings).
          // A unit where inspect is restricted still lists and benches what ps knows.
        }
      }
      for (const row of rows) {
        entries.push({
          row,
          inspect: inspected.get(containerId(row)) ?? null,
          runtime: "podman",
        });
      }
    }
    anyTransportOk = true;
  } catch (err) {
    failures.push(err);
  }

  // Remote units may run Docker without Podman (the local Docker path above
  // needs a mounted socket): fall back to the Docker API over SSH when the
  // Podman CLI found no LLM containers.
  if (!useSocket && !spark?.isLocal && entries.length === 0) {
    try {
      const viaRemote = await listViaRemoteDocker(spark, { exec: opts.exec, timeoutMs: opts.timeoutMs });
      for (const row of viaRemote.rows) {
        entries.push({
          row,
          inspect: viaRemote.inspected.get(containerId(row)) ?? null,
          runtime: "docker",
        });
      }
      anyTransportOk = true;
    } catch (err) {
      dockerFailure = err;
      failures.push(err);
    }
  }

  if (useDocker) {
    try {
      const viaDocker = await listViaDockerSocket(dockerSocketPath, {
        timeoutMs: opts.timeoutMs,
        apiRequest: opts.apiRequest,
      });
      for (const row of viaDocker.rows) {
        entries.push({
          row,
          inspect: viaDocker.inspected.get(containerId(row)) ?? null,
          runtime: "docker",
        });
      }
      anyTransportOk = true;
    } catch (err) {
      failures.push(err);
    }
  }

  /** @type {Record<string, any> | null} */
  let native = null;
  if (wantNative) {
    try {
      native = await nativeOllamaContainer({ fetchImpl: opts.fetchImpl });
    } catch {
      /* native discovery is best-effort */
    }
  }

  if (!anyTransportOk && !native) {
    const first = failures[0];
    const wrapped =
      first && typeof first === "object" && "code" in first && String(first.code).startsWith("PODMAN_")
        ? first
        : podmanError(spark, first);
    let message = wrapped instanceof Error ? wrapped.message : String(wrapped);
    if (dockerFailure) {
      const dockerMsg = dockerFailure instanceof Error ? dockerFailure.message : String(dockerFailure);
      message = `${message} The Docker socket API over SSH also failed: ${dockerMsg}`;
    }
    return {
      available: false,
      containers: [],
      error: message,
    };
  }
  let containers = entries.map((entry) =>
    normalizeContainer(entry.row, entry.inspect, entry.runtime)
  );
  if (native) containers.push(native);
  if (opts.probe !== false) {
    await Promise.all(
      containers.map(async (container) => {
        if (!container.running) return;
        const probe = await probeContainer(spark, container, {
          fetchImpl: opts.fetchImpl,
          timeoutMs: PROBE_TIMEOUT_MS,
        });
        container.endpointAvailable = probe.available;
        container.endpointError = probe.error;
        container.models = probe.models;
        container.modelIds = probe.modelIds;
        if (probe.contextLength != null) container.contextLength = probe.contextLength;
        if (!container.model && probe.modelIds.length) container.model = probe.modelIds[0];
      })
    );
  }
  containers = containers.sort((a, b) => {
    const run = Number(b.running) - Number(a.running);
    return run || a.name.localeCompare(b.name);
  });
  return { available: true, containers, error: null };
}

/**
 * One container by id, short id or name.
 *
 * @param {object} spark
 * @param {string} ref
 * @param {{ exec?: Function, probe?: boolean, fetchImpl?: typeof fetch }} [opts]
 * @returns {Promise<Record<string, any> | null>}
 */
export async function findVllmContainer(spark, ref, opts = {}) {
  const wanted = text(ref).trim();
  if (!wanted) return null;
  const list = await listVllmContainers(spark, { ...opts, probe: opts.probe === true });
  if (!list.available) return null;
  return (
    list.containers.find(
      (c) => c.id === wanted || c.name === wanted || (wanted.length >= 6 && c.id.startsWith(wanted))
    ) || null
  );
}

/**
 * Resolve a Podman container into the same target shape `benchHttpTarget`
 * returns for a Remote endpoint, so the existing bench managers hold the SSH
 * tunnel (when needed) for the whole job and close it afterwards.
 *
 * @param {object} spark
 * @param {string} ref
 * @param {{ exec?: Function, fetchImpl?: typeof fetch, onStatus?: (msg: string) => void }} [opts]
 * @returns {Promise<{
 *   port: number, host: null, tls: false, custom: true, apiKey: null,
 *   podman: { id: string, name: string, image: string, backend: string, modelId: string | null, contextLength: number | null },
 *   resolveTarget: (ctx: { onStatus?: Function, signal?: AbortSignal }) => Promise<any>,
 * }>}
 */
export async function resolvePodmanBenchTarget(spark, ref, opts = {}) {
  const wanted = text(ref).trim();
  const list = await listVllmContainers(spark, {
    exec: opts.exec,
    socketPath: opts.socketPath,
    dockerSocketPath: opts.dockerSocketPath,
    apiRequest: opts.apiRequest,
    nativeOllama: opts.nativeOllama,
    fetchImpl: opts.fetchImpl,
    probe: false,
  });
  if (!list.available) {
    const err = new Error(list.error || `Podman is not available on ${spark?.name || spark?.id || "this unit"}`);
    // @ts-expect-error — route layer reads status.
    err.status = 503;
    throw err;
  }
  const container =
    list.containers.find(
      (c) =>
        c.id === wanted ||
        c.name === wanted ||
        (wanted.length >= 6 && c.id.startsWith(wanted))
    ) || null;
  if (!container) {
    const err = new Error(`LLM container "${ref}" was not found on this unit`);
    // @ts-expect-error — route layer reads status.
    err.status = 404;
    throw err;
  }
  if (!container.running) {
    const err = new Error(`LLM container "${container.name}" is not running`);
    // @ts-expect-error — route layer reads status.
    err.status = 409;
    throw err;
  }
  const port = portNumber(container.hostPort);
  if (port == null) {
    const err = new Error(
      `LLM container "${container.name}" publishes no TCP port to benchmark`
    );
    // @ts-expect-error — route layer reads status.
    err.status = 400;
    throw err;
  }

  // Discover the served model id through the same path the job will use. A
  // failure is not fatal: the command line may still name the model.
  let modelId = container.model;
  let contextLength = container.contextLength;
  try {
    const probe = await probeContainer(spark, container, { fetchImpl: opts.fetchImpl });
    if (probe.modelIds.length) {
      modelId = modelId && probe.modelIds.includes(modelId) ? modelId : probe.modelIds[0];
    }
    if (probe.contextLength != null) contextLength = probe.contextLength;
  } catch {
    /* keep the command-line model */
  }

  return {
    port,
    host: null,
    tls: /** @type {const} */ (false),
    custom: true,
    apiKey: null,
    podman: {
      id: container.id,
      name: container.name,
      image: container.image,
      backend: container.kind === "ollama" ? "ollama" : "vllm",
      modelId,
      contextLength,
    },
    resolveTarget: async ({ onStatus, signal } = {}) => {
      const target = await resolveLlmHttpTarget(spark, port, { onStatus, signal });
      return { ...target, tls: false };
    },
  };
}
