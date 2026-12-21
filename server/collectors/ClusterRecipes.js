/**
 * MiaAI-Lab recipe catalog for the Spark-Cluster tab: lists the GitHub
 * account's DGX Spark serving recipes (DeepSeek V4 Flash et al.), fetches a
 * recipe's README / compose files / Dockerfile / env example for display,
 * and deploys a compose recipe onto a node with the stored HuggingFace
 * token written to a 0600 env file (stdin only, never argv), which lifts
 * HF download rate limits and unlocks gated weights on first start.
 *
 * GitHub access is unauthenticated and cached (10 min) to stay well inside
 * the hourly rate limit. All network and node-exec seams are injectable.
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { HOST_PATHS } from "../config.js";
import { sshExec } from "./ssh.js";
import { shellQuote } from "./PodmanVllm.js";

export const RECIPES_OWNER = "MiaAI-Lab";
const GH_API = "https://api.github.com";
const GH_RAW = "https://raw.githubusercontent.com";
const LIST_TTL_MS = 10 * 60_000;
const DETAIL_TTL_MS = 10 * 60_000;
const MAX_PAGES = 3;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

let listCache = null;
const detailCache = new Map();

/** Test helper: drop the in-memory GitHub caches. */
export function __resetRecipeCachesForTest() {
  listCache = null;
  detailCache.clear();
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const isServingRecipe = (name, description) =>
  /dgx|spark/i.test(`${name} ${description || ""}`);
const isDeepSeekRepo = (name, description) => /deepseek/i.test(`${name} ${description || ""}`);

async function ghJson(fetchImpl, url) {
  const res = await fetchImpl(url, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "foxdash-spark-cluster-recipes" },
  });
  const bodyText = await res.text().catch(() => "");
  let data = null;
  try {
    data = JSON.parse(bodyText);
  } catch {
    data = null;
  }
  if (!res.ok) {
    let hint = "";
    if (res.status === 403) {
      const reset = res.headers?.get?.("x-ratelimit-reset");
      const waitMs = reset ? Number(reset) * 1000 - Date.now() : NaN;
      if (Number.isFinite(waitMs) && waitMs > 0) hint = ` (rate limit resets in ~${Math.ceil(waitMs / 60000)} min)`;
    }
    throw httpError(
      res.status === 404 ? 404 : 502,
      `GitHub API ${res.status}: ${data?.message || res.statusText || "request failed"}${hint}`
    );
  }
  return data;
}

/** All repos of the recipes account, classified recipe/not and DeepSeek or not. */
export async function listClusterRecipes({ fetchImpl = fetch, now = Date.now } = {}) {
  if (listCache && now() - listCache.at < LIST_TTL_MS) {
    return { ...listCache.data, cached: true };
  }
  const repos = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const data = await ghJson(
      fetchImpl,
      `${GH_API}/users/${RECIPES_OWNER}/repos?per_page=100&page=${page}&sort=updated`
    );
    if (!Array.isArray(data) || data.length === 0) break;
    repos.push(...data);
    if (data.length < 100) break;
  }
  const recipes = repos
    .map((r) => ({
      name: r.name,
      description: r.description || "",
      htmlUrl: r.html_url || `https://github.com/${RECIPES_OWNER}/${r.name}`,
      stars: Number(r.stargazers_count) || 0,
      pushedAt: r.pushed_at || null,
      language: r.language || null,
      topics: Array.isArray(r.topics) ? r.topics : [],
      defaultBranch: r.default_branch || "main",
      archived: Boolean(r.archived),
      isRecipe: isServingRecipe(r.name, r.description || ""),
      isDeepSeek: isDeepSeekRepo(r.name, r.description || ""),
    }))
    .sort(
      (a, b) =>
        Number(b.isRecipe) - Number(a.isRecipe) ||
        Number(b.isDeepSeek) - Number(a.isDeepSeek) ||
        b.stars - a.stars
    );
  const data = { owner: RECIPES_OWNER, recipes, fetchedAt: new Date(now()).toISOString(), cached: false };
  listCache = { at: now(), data };
  return data;
}

async function ghRaw(fetchImpl, repo, branch, filePath) {
  const encoded = filePath.split("/").map(encodeURIComponent).join("/");
  const res = await fetchImpl(`${GH_RAW}/${RECIPES_OWNER}/${repo}/${branch}/${encoded}`, {
    headers: { "User-Agent": "foxdash-spark-cluster-recipes" },
  });
  if (!res.ok) return null;
  return res.text();
}

const depthOf = (p) => p.split("/").length;

/** README + compose/Dockerfile/env-example contents for one recipe repo. */
export async function getClusterRecipeDetail(repo, { fetchImpl = fetch, now = Date.now } = {}) {
  if (!REPO_RE.test(String(repo || ""))) throw httpError(400, "Invalid recipe name");
  const hit = detailCache.get(repo);
  if (hit && now() - hit.at < DETAIL_TTL_MS) return hit.data;

  let meta = null;
  try {
    const listed = await listClusterRecipes({ fetchImpl, now });
    meta = listed.recipes.find((r) => r.name === repo) || null;
  } catch {
    meta = null;
  }
  if (!meta) {
    const data = await ghJson(fetchImpl, `${GH_API}/repos/${RECIPES_OWNER}/${repo}`);
    meta = {
      name: data.name,
      description: data.description || "",
      htmlUrl: data.html_url || `https://github.com/${RECIPES_OWNER}/${repo}`,
      stars: Number(data.stargazers_count) || 0,
      pushedAt: data.pushed_at || null,
      language: data.language || null,
      topics: Array.isArray(data.topics) ? data.topics : [],
      defaultBranch: data.default_branch || "main",
      archived: Boolean(data.archived),
      isRecipe: isServingRecipe(data.name, data.description || ""),
      isDeepSeek: isDeepSeekRepo(data.name, data.description || ""),
    };
  }
  const branch = meta.defaultBranch || "main";
  const treeData = await ghJson(
    fetchImpl,
    `${GH_API}/repos/${RECIPES_OWNER}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`
  );
  const entries = (Array.isArray(treeData?.tree) ? treeData.tree : []).filter((t) => t.type === "blob");
  const paths = entries.map((t) => t.path);

  const readmePath = paths.find((p) => /^README(\.[^/]*)?$/i.test(p)) || null;
  const composePaths = paths
    .filter((p) => /(^|\/)docker-compose[^/]*\.ya?ml$/i.test(p) && depthOf(p) <= 2)
    .sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b))
    .slice(0, 3);
  const dockerfilePaths = paths
    .filter((p) => /(^|\/)Dockerfile[^/]*$/.test(p) && depthOf(p) <= 1)
    .sort()
    .slice(0, 2);
  const envExamplePath = paths.find((p) => /(^|\/)\.env[^/]*example/i.test(p)) || null;
  const scripts = paths.filter((p) => /^[^/]+\.sh$/.test(p)).slice(0, 12);

  const fetchCap = async (p, cap) => {
    if (!p) return null;
    const text = await ghRaw(fetchImpl, repo, branch, p).catch(() => null);
    return text == null ? null : text.slice(0, cap);
  };

  const composeFiles = [];
  for (const p of composePaths) {
    const content = await fetchCap(p, 64_000);
    if (content != null) composeFiles.push({ path: p, content });
  }
  const dockerfiles = [];
  for (const p of dockerfilePaths) {
    const content = await fetchCap(p, 32_000);
    if (content != null) dockerfiles.push({ path: p, content });
  }

  const data = {
    repo: meta,
    branch,
    truncated: Boolean(treeData?.truncated),
    readme: readmePath ? await fetchCap(readmePath, 60_000) : null,
    readmePath,
    composeFiles,
    dockerfiles,
    envExample: envExamplePath
      ? { path: envExamplePath, content: await fetchCap(envExamplePath, 16_000) }
      : null,
    scripts,
  };
  detailCache.set(repo, { at: now(), data });
  return data;
}

function hostMountNs() {
  try {
    const ns = path.join(HOST_PATHS.PROC, "1", "ns", "mnt");
    return fs.existsSync(ns) ? ns : null;
  } catch {
    return null;
  }
}

/** Run a shell command on a node: SSH for remote, host-namespace shell locally. */
async function defaultExecOnNode(spark, command, { input = "", timeoutMs = 120_000 } = {}) {
  if (!spark?.isLocal) {
    return sshExec(spark, command, { input, timeoutMs });
  }
  const mnt = hostMountNs();
  const file = mnt ? "nsenter" : "sh";
  const args = mnt ? [`--mount=${mnt}`, "--", "sh", "-c", command] : ["-c", command];
  return new Promise((resolve, reject) => {
    const proc = spawn(file, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, timeoutMs);
    timer.unref?.();
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (d) => {
      stdout += d;
    });
    proc.stderr.on("data", (d) => {
      stderr += d;
    });
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error((stderr || stdout || `exit ${code}`).trim()));
    });
    if (input) proc.stdin.end(input);
    else proc.stdin.end();
  });
}

/**
 * Deploy one compose recipe onto a node: write the compose file and a 0600
 * env file (HF_TOKEN when configured, stdin only — never argv), then
 * `docker compose up -d` (or podman compose). The repo/compose selection is
 * re-derived server-side from the live repo tree, never trusted from the
 * caller beyond choosing among the files actually present.
 */
export async function deployClusterRecipe({
  spark,
  repo,
  composePath = null,
  hfToken = null,
  execOnNode = defaultExecOnNode,
  fetchImpl = fetch,
  now = Date.now,
} = {}) {
  if (!spark) throw httpError(404, "Spark not found");
  if (!REPO_RE.test(String(repo || ""))) throw httpError(400, "Invalid recipe name");
  const detail = await getClusterRecipeDetail(repo, { fetchImpl, now });
  const chosen = composePath
    ? detail.composeFiles.find((f) => f.path === composePath) || null
    : detail.composeFiles[0] || null;
  if (!chosen) {
    throw httpError(400, "This recipe has no deployable docker-compose file at its root");
  }
  const startedAt = now();
  const dir = `$HOME/foxdash-recipes/${repo}`;
  const file = chosen.path.split("/").pop();
  const exec = (cmd, opts) => execOnNode(spark, cmd, opts);

  await exec(`mkdir -p ${shellQuote(dir)}`);
  await exec(`cat > ${shellQuote(`${dir}/${file}`)}`, { input: chosen.content });
  const envBody = hfToken ? `HF_TOKEN=${String(hfToken).replace(/[\r\n]+/g, "")}\n` : "";
  await exec(`(umask 077; cat > ${shellQuote(`${dir}/.env`)})`, { input: envBody });

  const runtimeOut = String(await exec(`command -v docker || command -v podman || true`)).trim();
  const bin = runtimeOut.includes("docker") ? "docker" : runtimeOut.includes("podman") ? "podman" : null;
  if (!bin) throw httpError(400, `No docker or podman compose runtime found on ${spark.name || spark.id}`);

  let output = "";
  try {
    output = String(
      await exec(`cd ${shellQuote(dir)} && ${bin} compose --env-file .env -f ${shellQuote(file)} up -d`, {
        timeoutMs: 15 * 60_000,
      })
    );
  } catch (err) {
    throw httpError(502, `Compose up failed on ${spark.name || spark.id}: ${String(err?.message || err).slice(0, 600)}`);
  }
  return {
    repo,
    composePath: chosen.path,
    dir: `~/foxdash-recipes/${repo}`,
    runtime: bin,
    hfTokenWritten: Boolean(envBody),
    durationMs: now() - startedAt,
    outputTail: output.slice(-2000),
  };
}
