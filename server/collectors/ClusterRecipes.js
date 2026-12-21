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
import { spawn, spawnSync } from "node:child_process";
import { HOST_PATHS, ROOT } from "../config.js";
import { sshExec } from "./ssh.js";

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

// ─── Local recipes (staged recipe trees on this host) ──────────────────────

/**
 * Directory holding local recipe trees. FOXDASH_CLUSTER_RECIPES_DIR wins
 * (absolute paths resolve under the host root in production, relative to the
 * repo root otherwise); defaults to the fleet's usual WorkBook checkout.
 * Returns null when no candidate directory exists.
 */
export function localRecipesRoot() {
  const envDir = (process.env.FOXDASH_CLUSTER_RECIPES_DIR || "").trim();
  const candidates = [];
  if (envDir) {
    candidates.push(path.isAbsolute(envDir) ? path.join(HOST_PATHS.ROOT, envDir) : path.join(ROOT, envDir));
    if (path.isAbsolute(envDir)) candidates.push(envDir);
  }
  candidates.push(path.join(HOST_PATHS.ROOT, "home", "fox", "WorkBook"));
  candidates.push(path.join(path.dirname(ROOT), "WorkBook"));
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isDirectory()) return c;
    } catch {
      /* try next */
    }
  }
  return null;
}

/** Subdirectories of `root` that look like deployable recipes (compose/Dockerfile). */
export function listLocalRecipes(root = localRecipesRoot()) {
  if (!root) return [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  const out = [];
  for (const name of dirs) {
    if (!REPO_RE.test(name)) continue;
    const dir = path.join(root, name);
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    const hasCompose = entries.some((f) => /^docker-compose[^/]*\.ya?ml$/i.test(f));
    const hasDockerfile = entries.some((f) => /^Dockerfile/.test(f));
    if (!hasCompose && !hasDockerfile) continue;
    let description = "";
    const readme = entries.find((f) => /^README(\.[^/]*)?$/i.test(f));
    if (readme) {
      const text = readTextCapped(path.join(dir, readme), 4000) || "";
      const line = text.split("\n").map((s) => s.trim()).find((s) => s && !s.startsWith("#") && !s.startsWith("<"));
      description = (line || "").slice(0, 160);
    }
    let pushedAt = null;
    try {
      pushedAt = fs.statSync(dir).mtime.toISOString();
    } catch {
      /* ignore */
    }
    out.push({
      name,
      description,
      htmlUrl: "",
      stars: 0,
      pushedAt,
      language: null,
      topics: [],
      defaultBranch: "local",
      archived: false,
      isRecipe: true,
      isDeepSeek: isDeepSeekRepo(name, description),
      source: "local",
    });
  }
  return out.sort((a, b) => Number(b.isDeepSeek) - Number(a.isDeepSeek) || a.name.localeCompare(b.name));
}

function readTextCapped(file, cap) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return null;
    return fs.readFileSync(file, "utf8").slice(0, cap);
  } catch {
    return null;
  }
}

function walkLocalFiles(dir, base, depth = 0, out = []) {
  if (depth > 2) return out;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === ".git" || e.name === "node_modules") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkLocalFiles(p, base, depth + 1, out);
    else if (e.isFile()) out.push(path.relative(base, p));
  }
  return out;
}

/** Key names from a local env file with values redacted (never leaves the server). */
function envKeysRedacted(content) {
  return content
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(l))
    .map((l) => {
      const i = l.indexOf("=");
      return `${l.slice(0, i)}=${l.slice(i + 1) ? "***" : ""}`;
    })
    .join("\n");
}

function resolveLocalRecipeDir(root, repo) {
  const dir = path.join(root, String(repo));
  let realRoot;
  let realDir;
  try {
    realRoot = fs.realpathSync(root);
    realDir = fs.realpathSync(dir);
  } catch {
    throw httpError(404, `Local recipe not found: ${repo}`);
  }
  if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep)) {
    throw httpError(400, "Invalid recipe path");
  }
  return realDir;
}

/** Detail for a local recipe tree, read from disk (env values redacted). */
export function getLocalRecipeDetail(repo, { root = localRecipesRoot() } = {}) {
  if (!REPO_RE.test(String(repo || ""))) throw httpError(400, "Invalid recipe name");
  if (!root) throw httpError(400, "No local recipes directory configured (FOXDASH_CLUSTER_RECIPES_DIR)");
  const dir = resolveLocalRecipeDir(root, repo);
  const meta = listLocalRecipes(root).find((r) => r.name === repo) || null;
  if (!meta) throw httpError(404, `Local recipe not found: ${repo}`);

  const rel = walkLocalFiles(dir, dir);
  const read = (relPath, cap) => readTextCapped(path.join(dir, relPath), cap);
  const byDepth = (a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b);
  const readmePath = rel.find((p) => /^README(\.[^/]*)?$/i.test(p)) || null;
  const composeFiles = rel
    .filter((p) => /(^|\/)docker-compose[^/]*\.ya?ml$/i.test(p) && p.split("/").length <= 2)
    .sort(byDepth)
    .slice(0, 3)
    .map((p) => ({ path: p, content: read(p, 64_000) }))
    .filter((f) => f.content != null);
  const dockerfiles = rel
    .filter((p) => /(^|\/)Dockerfile[^/]*$/.test(p) && p.split("/").length <= 1)
    .sort()
    .slice(0, 2)
    .map((p) => ({ path: p, content: read(p, 32_000) }))
    .filter((f) => f.content != null);
  const envExampleRel = rel.find((p) => /(^|\/)\.env[^/]*example/i.test(p)) || null;
  const envLive = rel.find((p) => p === ".env.dspark") || null;
  let envExample = null;
  if (envExampleRel) {
    const content = read(envExampleRel, 16_000);
    if (content != null) envExample = { path: envExampleRel, content };
  } else if (envLive) {
    const raw = read(envLive, 32_000);
    if (raw != null) envExample = { path: envLive, content: envKeysRedacted(raw) };
  }
  const prepRel =
    rel.find((p) => /^prepare[^/]*\.sh$/i.test(p)) || rel.find((p) => /^[^/]+\.sh$/.test(p)) || null;
  return {
    repo: meta,
    branch: "local",
    truncated: false,
    source: "local",
    readme: readmePath ? read(readmePath, 60_000) : null,
    readmePath,
    composeFiles,
    dockerfiles,
    envExample,
    prepScript: prepRel ? { path: prepRel, content: read(prepRel, 16_000) } : null,
    scripts: rel.filter((p) => /^[^/]+\.sh$/.test(p)).slice(0, 12),
  };
}

/** Validate user-supplied extra env lines (KEY=value, no CR/LF smuggling). */
function cleanEnvExtraLines(envExtra) {
  if (typeof envExtra !== "string") return [];
  return envExtra
    .split("\n")
    .map((l) => l.replace(/\r/g, "").trim())
    .filter((l) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(l));
}

/**
 * Deploy a LOCAL recipe tree onto a node: tar the tree from this host,
 * stream base64 over SSH stdin (or unpack locally), write the 0600 env file
 * (HF token + operator extra lines), the HF token file for prepare scripts,
 * then compose up with .env.dspark (when present) under the deploy .env.
 */
export async function deployLocalClusterRecipe({
  spark,
  repo,
  composePath = null,
  hfToken = null,
  envExtra = "",
  execOnNode = defaultExecOnNode,
  root = localRecipesRoot(),
  now = Date.now,
} = {}) {
  if (!spark) throw httpError(404, "Spark not found");
  if (!REPO_RE.test(String(repo || ""))) throw httpError(400, "Invalid recipe name");
  if (!root) throw httpError(400, "No local recipes directory configured (FOXDASH_CLUSTER_RECIPES_DIR)");
  const dir = resolveLocalRecipeDir(root, repo);
  const rel = walkLocalFiles(dir, dir);
  const candidates = rel
    .filter((p) => /(^|\/)docker-compose[^/]*\.ya?ml$/i.test(p) && p.split("/").length <= 2)
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  const chosen = composePath ? candidates.find((p) => p === composePath) || null : candidates[0] || null;
  if (!chosen) throw httpError(400, "No deployable docker-compose file at this recipe's root");
  const file = chosen.split("/").pop();
  if (!/^[\w.-]+$/.test(file)) throw httpError(400, "Invalid compose file name");

  const startedAt = now();
  const tar = spawnSync("tar", ["-czf", "-", "-C", root, repo], { maxBuffer: 64 * 1024 * 1024 });
  if (tar.status !== 0 || !tar.stdout?.length) {
    throw httpError(500, `Could not archive local recipe: ${String(tar.stderr || "").slice(0, 300)}`);
  }
  const b64 = tar.stdout.toString("base64");
  const dq = (s) => `"${s}"`;
  const targetDir = `$HOME/foxdash-recipes/${repo}`;
  const exec = (cmd, opts) => execOnNode(spark, cmd, opts);

  await exec(`mkdir -p ${dq(targetDir)}`);
  await exec(`base64 -d | tar xzf - -C ${dq("$HOME/foxdash-recipes")}`, { input: b64 });

  const extraLines = cleanEnvExtraLines(envExtra);
  const envLines = [];
  const cleanToken = hfToken ? String(hfToken).replace(/[\r\n]+/g, "") : "";
  if (cleanToken) envLines.push(`HF_TOKEN=${cleanToken}`);
  envLines.push(...extraLines);
  const envBody = envLines.length ? `${envLines.join("\n")}\n` : "";
  await exec(`(umask 077; cat > ${dq(`${targetDir}/.env`)})`, { input: envBody });
  if (cleanToken) {
    await exec(`mkdir -p ${dq("$HOME/.cache/huggingface")} && (umask 077; cat > ${dq("$HOME/.cache/huggingface/token")})`, {
      input: cleanToken,
    });
  }

  const runtimeOut = String(await exec(`command -v docker || command -v podman || true`)).trim();
  const bin = runtimeOut.includes("docker") ? "docker" : runtimeOut.includes("podman") ? "podman" : null;
  if (!bin) throw httpError(400, `No docker or podman compose runtime found on ${spark.name || spark.id}`);

  const hasDsparkEnv = String(await exec(`test -f ${dq(`${targetDir}/.env.dspark`)} && echo yes || true`)).includes("yes");
  const envArgs = [hasDsparkEnv ? "--env-file .env.dspark" : null, "--env-file .env"].filter(Boolean).join(" ");
  let output = "";
  try {
    output = String(
      await exec(`cd ${dq(targetDir)} && ${bin} compose ${envArgs} -f ${dq(file)} up -d`, {
        timeoutMs: 15 * 60_000,
      })
    );
  } catch (err) {
    throw httpError(502, `Compose up failed on ${spark.name || spark.id}: ${String(err?.message || err).slice(0, 600)}`);
  }
  return {
    repo,
    composePath: chosen,
    dir: `~/foxdash-recipes/${repo}`,
    runtime: bin,
    hfTokenWritten: Boolean(cleanToken),
    envExtraLines: extraLines.length,
    durationMs: now() - startedAt,
    outputTail: output.slice(-2000),
    source: "local",
  };
}

/**
 * All repos of the recipes account, classified recipe/not and DeepSeek or
 * not, merged with any local recipe trees staged on this host (local copies
 * win on name collisions). When GitHub is unreachable/rate-limited but
 * locals exist, they are returned with `githubError` set instead of failing.
 */
export async function listClusterRecipes({ fetchImpl = fetch, now = Date.now } = {}) {
  if (listCache && now() - listCache.at < LIST_TTL_MS) {
    return { ...listCache.data, cached: true };
  }
  const root = localRecipesRoot();
  const locals = listLocalRecipes(root);
  let github = [];
  let githubError = null;
  try {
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
    github = repos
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
        source: "github",
      }))
      .sort(
        (a, b) =>
          Number(b.isRecipe) - Number(a.isRecipe) ||
          Number(b.isDeepSeek) - Number(a.isDeepSeek) ||
          b.stars - a.stars
      );
  } catch (err) {
    githubError = err instanceof Error ? err.message : String(err);
    if (locals.length === 0) throw err;
  }
  const localNames = new Set(locals.map((r) => r.name));
  const recipes = [...locals, ...github.filter((r) => !localNames.has(r.name))];
  const data = {
    owner: RECIPES_OWNER,
    recipes,
    fetchedAt: new Date(now()).toISOString(),
    cached: false,
    githubError,
    localRoot: root,
  };
  if (!githubError) listCache = { at: now(), data };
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
  // A staged local copy of the same recipe wins over the GitHub remote.
  const localRoot = localRecipesRoot();
  if (localRoot && listLocalRecipes(localRoot).some((r) => r.name === repo)) {
    return getLocalRecipeDetail(repo, { root: localRoot });
  }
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

  const prepPath =
    paths.find((p) => /^prepare[^/]*\.sh$/i.test(p)) || scripts[0] || null;
  const data = {
    repo: meta,
    branch,
    truncated: Boolean(treeData?.truncated),
    source: "github",
    readme: readmePath ? await fetchCap(readmePath, 60_000) : null,
    readmePath,
    composeFiles,
    dockerfiles,
    envExample: envExamplePath
      ? { path: envExamplePath, content: await fetchCap(envExamplePath, 16_000) }
      : null,
    prepScript: prepPath ? { path: prepPath, content: await fetchCap(prepPath, 16_000) } : null,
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
  // The container's HOME (/root) must not leak into host-namespace shells:
  // recipe paths are built on $HOME (~/foxdash-recipes, HF cache mounts).
  const sshUser = spark.ssh?.user;
  const home = sshUser ? (sshUser === "root" ? "/root" : `/home/${sshUser}`) : null;
  const env = home ? { ...process.env, HOME: home } : process.env;
  return new Promise((resolve, reject) => {
    const proc = spawn(file, args, { env, stdio: ["pipe", "pipe", "pipe"] });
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
  envExtra = "",
  execOnNode = defaultExecOnNode,
  fetchImpl = fetch,
  now = Date.now,
} = {}) {
  if (!spark) throw httpError(404, "Spark not found");
  if (!REPO_RE.test(String(repo || ""))) throw httpError(400, "Invalid recipe name");
  const localRoot = localRecipesRoot();
  if (localRoot && listLocalRecipes(localRoot).some((r) => r.name === repo)) {
    return deployLocalClusterRecipe({ spark, repo, composePath, hfToken, envExtra, execOnNode, root: localRoot, now });
  }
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
  if (!/^[\w.-]+$/.test(file)) throw httpError(400, "Invalid compose file name");
  const exec = (cmd, opts) => execOnNode(spark, cmd, opts);
  // Double-quoted so $HOME expands on the node; every segment is validated
  // to [A-Za-z0-9._-] above (repo regex, compose basename check).
  const dq = (s) => `"${s}"`;

  await exec(`mkdir -p ${dq(dir)}`);
  await exec(`cat > ${dq(`${dir}/${file}`)}`, { input: chosen.content });
  const cleanToken = hfToken ? String(hfToken).replace(/[\r\n]+/g, "") : "";
  const extraLines = cleanEnvExtraLines(envExtra);
  const envLines = [...(cleanToken ? [`HF_TOKEN=${cleanToken}`] : []), ...extraLines];
  const envBody = envLines.length ? `${envLines.join("\n")}\n` : "";
  await exec(`(umask 077; cat > ${dq(`${dir}/.env`)})`, { input: envBody });
  if (cleanToken) {
    // Prepare scripts also honor ~/.cache/huggingface/token (huggingface-cli login file).
    await exec(`mkdir -p ${dq("$HOME/.cache/huggingface")} && (umask 077; cat > ${dq("$HOME/.cache/huggingface/token")})`, {
      input: cleanToken,
    });
  }

  const runtimeOut = String(await exec(`command -v docker || command -v podman || true`)).trim();
  const bin = runtimeOut.includes("docker") ? "docker" : runtimeOut.includes("podman") ? "podman" : null;
  if (!bin) throw httpError(400, `No docker or podman compose runtime found on ${spark.name || spark.id}`);

  let output = "";
  try {
    output = String(
      await exec(`cd ${dq(dir)} && ${bin} compose --env-file .env -f ${dq(file)} up -d`, {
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
    hfTokenWritten: Boolean(cleanToken),
    envExtraLines: extraLines.length,
    durationMs: now() - startedAt,
    outputTail: output.slice(-2000),
    source: "github",
  };
}
