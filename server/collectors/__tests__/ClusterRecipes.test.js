/**
 * ClusterRecipes: MiaAI-Lab catalog mapping/badges, recipe detail picking,
 * and compose deploy orchestration (token only ever travels via stdin).
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import {
  deployClusterRecipe,
  getClusterRecipeDetail,
  listClusterRecipes,
  __resetRecipeCachesForTest,
} from "../ClusterRecipes.js";

const REPOS = [
  {
    name: "DeepSeekV4-Flash-2x-DGX-Sparks",
    description: "DeepSeek V4 Flash on 2x DGX Sparks with TensorFold",
    html_url: "https://github.com/MiaAI-Lab/DeepSeekV4-Flash-2x-DGX-Sparks",
    stargazers_count: 10,
    pushed_at: "2026-12-01T00:00:00Z",
    language: "Python",
    topics: [],
    default_branch: "main",
    archived: false,
  },
  {
    name: "Qwen3-DGX-Spark-Recipe",
    description: "Qwen3 on one DGX Spark with vLLM",
    html_url: "https://github.com/MiaAI-Lab/Qwen3-DGX-Spark-Recipe",
    stargazers_count: 500,
    pushed_at: "2026-11-01T00:00:00Z",
    language: "Shell",
    topics: [],
    default_branch: "main",
    archived: false,
  },
  {
    name: "some-tool",
    description: "A handy tool",
    html_url: "https://github.com/MiaAI-Lab/some-tool",
    stargazers_count: 999,
    pushed_at: "2026-12-10T00:00:00Z",
    language: "TypeScript",
    topics: [],
    default_branch: "main",
    archived: false,
  },
];

const TREE = [
  { path: "README.md", type: "blob" },
  { path: "docker-compose.yml", type: "blob" },
  { path: "docker-compose.override.yml", type: "blob" },
  { path: "nested/docker-compose.deep.yml", type: "blob" },
  { path: "Dockerfile", type: "blob" },
  { path: ".env.example", type: "blob" },
  { path: "start.sh", type: "blob" },
  { path: "docs/notes.md", type: "blob" },
  { path: "src/app.py", type: "blob" },
];

function fakeFetch({ failList = false } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const u = String(url);
    const json = (data, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? "OK" : "Error",
      text: async () => JSON.stringify(data),
    });
    const text = (body, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      statusText: "OK",
      text: async () => body,
    });
    if (u.includes("/users/MiaAI-Lab/repos")) {
      if (failList) return json({ message: "rate limited" }, 403);
      return json(REPOS);
    }
    if (u.includes("/git/trees/")) return json({ truncated: false, tree: TREE });
    if (u.includes("raw.githubusercontent.com")) {
      if (u.endsWith("/README.md")) return text("# DeepSeek recipe\nRun it.\n");
      if (u.endsWith("/docker-compose.yml")) return text("services:\n  serve:\n    image: vllm/vllm-openai:latest\n");
      if (u.endsWith("/docker-compose.override.yml")) return text("services: {}\n");
      if (u.endsWith("/docker-compose.deep.yml")) return text("services:\n  deep: {}\n");
      if (u.endsWith("/Dockerfile")) return text("FROM vllm/vllm-openai:latest\n");
      if (u.endsWith("/.env.example")) return text("HF_TOKEN=\n");
      return text("nope", 404);
    }
    return json({ message: "not found" }, 404);
  };
  return { fetchImpl, calls };
}

test("listClusterRecipes classifies recipes and DeepSeek, recipes first", async () => {
  __resetRecipeCachesForTest();
  const { fetchImpl } = fakeFetch();
  const res = await listClusterRecipes({ fetchImpl });
  assert.equal(res.recipes.length, 3);
  const [first, second, third] = res.recipes;
  assert.equal(first.isRecipe, true);
  assert.equal(first.isDeepSeek, true);
  assert.equal(second.isRecipe, true);
  assert.equal(second.isDeepSeek, false);
  assert.equal(third.isRecipe, false);
});

test("listClusterRecipes caches within the TTL", async () => {
  const { fetchImpl, calls } = fakeFetch();
  await listClusterRecipes({ fetchImpl });
  const before = calls.length;
  const again = await listClusterRecipes({ fetchImpl });
  assert.equal(again.cached, true);
  assert.equal(calls.length, before);
});

test("getClusterRecipeDetail picks README, compose files, Dockerfile, env example, scripts", async () => {
  __resetRecipeCachesForTest();
  const { fetchImpl } = fakeFetch();
  const detail = await getClusterRecipeDetail("DeepSeekV4-Flash-2x-DGX-Sparks", { fetchImpl });
  assert.match(detail.readme, /DeepSeek recipe/);
  assert.deepEqual(
    detail.composeFiles.map((f) => f.path),
    ["docker-compose.override.yml", "docker-compose.yml", "nested/docker-compose.deep.yml"].sort((a, b) =>
      a.split("/").length - b.split("/").length || a.localeCompare(b)
    )
  );
  assert.equal(detail.dockerfiles[0].path, "Dockerfile");
  assert.equal(detail.envExample.path, ".env.example");
  assert.deepEqual(detail.scripts, ["start.sh"]);
});

test("deploy writes compose + 0600 env via stdin and runs compose up without the token in argv", async () => {
  __resetRecipeCachesForTest();
  const { fetchImpl } = fakeFetch();
  const calls = [];
  const execOnNode = async (spark, command, opts = {}) => {
    calls.push({ command, input: opts.input ?? "" });
    if (command.includes("command -v docker")) return "/usr/bin/docker\n";
    return "ok";
  };
  const out = await deployClusterRecipe({
    spark: { id: "spark-1", name: "Spark-1", isLocal: true },
    repo: "DeepSeekV4-Flash-2x-DGX-Sparks",
    hfToken: "hf_secretvalue1234",
    execOnNode,
    fetchImpl,
  });
  assert.equal(out.runtime, "docker");
  assert.equal(out.hfTokenWritten, true);
  assert.equal(out.dir, "~/foxdash-recipes/DeepSeekV4-Flash-2x-DGX-Sparks");
  const envWrite = calls.find((c) => c.command.includes("umask 077"));
  assert.ok(envWrite, "env file written under umask 077");
  assert.equal(envWrite.input, "HF_TOKEN=hf_secretvalue1234\n");
  const composeWrite = calls.find((c) => c.command.includes("cat >") && c.input.includes("services:"));
  assert.ok(composeWrite, "compose content written via stdin");
  assert.ok(calls.every((c) => !c.command.includes("hf_secretvalue1234")), "token must never appear in a command");
  const up = calls.find((c) => c.command.includes("compose") && c.command.includes("up -d"));
  assert.ok(up.command.includes("--env-file .env"));
});

function makeLocalRoot(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "foxdash-recipes-"));
  const root = path.join(base, "WorkBook");
  const repoDir = path.join(root, "DeepSeekTest");
  fs.mkdirSync(path.join(repoDir, "patches"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "docker-compose.yml"), "services:\n  serve: {}\n");
  fs.writeFileSync(path.join(repoDir, ".env.dspark"), "NODE_RANK=0\nSECRETKEY=shh-token-value\nEMPTY=\n");
  fs.writeFileSync(path.join(repoDir, "prepare-cache.sh"), "#!/bin/sh\necho prep\n");
  fs.writeFileSync(path.join(repoDir, "patches", "x.py"), "x = 1\n");
  const prev = process.env.FOXDASH_CLUSTER_RECIPES_DIR;
  process.env.FOXDASH_CLUSTER_RECIPES_DIR = root;
  t.after(() => {
    if (prev == null) delete process.env.FOXDASH_CLUSTER_RECIPES_DIR;
    else process.env.FOXDASH_CLUSTER_RECIPES_DIR = prev;
    fs.rmSync(base, { recursive: true, force: true });
  });
  return root;
}

test("local recipes survive a GitHub outage and redact env values in detail", async (t) => {
  makeLocalRoot(t);
  __resetRecipeCachesForTest();
  const { fetchImpl } = fakeFetch({ failList: true });
  const res = await listClusterRecipes({ fetchImpl });
  assert.ok(res.githubError, "github failure surfaced softly");
  const local = res.recipes.find((r) => r.name === "DeepSeekTest");
  assert.ok(local, "local recipe listed despite GitHub failure");
  assert.equal(local.source, "local");
  assert.equal(local.isDeepSeek, true);

  const detail = await getClusterRecipeDetail("DeepSeekTest", { fetchImpl });
  assert.equal(detail.source, "local");
  assert.equal(detail.composeFiles[0].path, "docker-compose.yml");
  assert.match(detail.envExample.content, /SECRETKEY=\*\*\*/);
  assert.ok(!detail.envExample.content.includes("shh-token-value"), "env values never leave the server");
  assert.match(detail.prepScript.content, /echo prep/);
});

test("deployLocal transfers the tree as tar, writes token+extra env, brings compose up", async (t) => {
  makeLocalRoot(t);
  __resetRecipeCachesForTest();
  const calls = [];
  const execOnNode = async (spark, command, opts = {}) => {
    calls.push({ command, input: opts.input ?? "" });
    if (command.includes("test -f")) return "yes\n";
    if (command.includes("command -v docker")) return "/usr/bin/docker\n";
    return "ok";
  };
  const out = await deployClusterRecipe({
    spark: { id: "spark-1", name: "Spark-1", isLocal: true },
    repo: "DeepSeekTest",
    hfToken: "hf_deploytoken",
    envExtra: "NODE_RANK=1\nnot an env line\nHEADLESS=1\n",
    execOnNode,
    fetchImpl: async () => {
      throw new Error("github must not be called for local deploy");
    },
  });
  assert.equal(out.source, "local");
  assert.equal(out.runtime, "docker");
  assert.equal(out.hfTokenWritten, true);
  assert.equal(out.envExtraLines, 2);
  const tarCall = calls.find((c) => c.command.includes("tar xzf"));
  assert.ok(tarCall, "tree transferred via tar over stdin");
  const tarBytes = gunzipSync(Buffer.from(tarCall.input, "base64"));
  assert.ok(tarBytes.includes("docker-compose.yml"), "tar carries the compose file");
  const envWrite = calls.find((c) => c.command.includes("umask 077") && c.command.includes("foxdash-recipes/DeepSeekTest/.env"));
  assert.match(envWrite.input, /HF_TOKEN=hf_deploytoken/);
  assert.match(envWrite.input, /NODE_RANK=1/);
  assert.ok(!envWrite.input.includes("not an env line"));
  const up = calls.find((c) => c.command.includes("compose") && c.command.includes("up -d"));
  assert.ok(up.command.includes("--env-file .env.dspark"), "recipe env file honored");
  assert.ok(up.command.includes("--env-file .env"), "deploy env file applied last");
  assert.ok(calls.every((c) => !c.command.includes("hf_deploytoken")), "token never in argv");
});

test("deploy rejects a compose path that is not in the repo tree", async () => {
  __resetRecipeCachesForTest();
  const { fetchImpl } = fakeFetch();
  await assert.rejects(
    deployClusterRecipe({
      spark: { id: "spark-1", name: "Spark-1", isLocal: true },
      repo: "DeepSeekV4-Flash-2x-DGX-Sparks",
      composePath: "../../etc/passwd",
      execOnNode: async () => "",
      fetchImpl,
    }),
    /no deployable docker-compose/
  );
});
