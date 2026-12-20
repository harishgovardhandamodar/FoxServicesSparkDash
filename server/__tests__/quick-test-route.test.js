/**
 * POST /api/sparks/:id/llm/quick-test sends one bounded chat completion to the
 * unit's configured LLM port (auto-discovering the model id from /v1/models
 * when the client doesn't name one) and refuses unconfigured ports, empty
 * prompts and unknown units.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isolatedConfigEnv } from "./isolatedEnv.js";

async function listening(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

test("quick-test relays one completion from the unit's LLM port and validates input", async (t) => {
  const seen = { modelsHits: 0, completions: [], modelsBroken: false };
  const fakeLlm = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    if (req.url === "/v1/models") {
      seen.modelsHits += 1;
      if (seen.modelsBroken) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "models down" }));
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "fake-model" }] }));
      }
    } else if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" });
      seen.completions.push(JSON.parse(body));
      res.end(JSON.stringify({
        choices: [{ message: { content: "hello from fake" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      }));
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    }
  });
  const llmPort = await listening(fakeLlm);
  t.after(() => { fakeLlm.closeAllConnections(); fakeLlm.close(); });

  const tmp = await mkdtemp(path.join(os.tmpdir(), "foxdash-quicktest-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const env = isolatedConfigEnv(tmp);
  await writeFile(env.SPARKS_JSON_PATH, '{"sparks":[]}\n');

  const reservation = createServer();
  const port = await listening(reservation);
  await new Promise((resolve) => reservation.close(resolve));

  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: path.resolve(import.meta.dirname, "../.."),
    env: { ...process.env, ...env, BIND_HOST: "127.0.0.1", PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGTERM"));
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  await Promise.race([
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`isolated dashboard did not start:\n${output}`)), 15000);
      child.stdout.on("data", () => {
        if (output.includes("server listening")) { clearTimeout(timer); resolve(); }
      });
    }),
  ]);

  const base = `http://127.0.0.1:${port}`;
  const created = await fetch(`${base}/api/sparks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "qt", name: "qt", lanIp: "127.0.0.1", isLocal: true, llmPorts: [llmPort],
      ssh: { host: "127.0.0.1", user: "spark", auth: "key" },
    }),
  });
  assert.equal(created.status, 200, await created.text());

  const post = (id, payload) => fetch(`${base}/api/sparks/${id}/llm/quick-test`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

  // Happy path without a model id: discovered from /v1/models.
  // The unit's own LLM probe also polls the fake server, so match our
  // requests by content instead of counting raw hits.
  const ours = (content) => seen.completions.find((c) => c.messages?.some((m) => m.content === content));

  const ok = await post("qt", { prompt: "Say hi", maxTokens: 64 });
  assert.equal(ok.status, 200);
  const result = await ok.json();
  assert.equal(result.content, "hello from fake");
  assert.equal(result.modelId, "fake-model");
  assert.equal(result.port, llmPort);
  assert.equal(result.usage.total_tokens, 7);
  assert.ok(seen.modelsHits >= 1, "model discovery (or the unit probe) listed models");
  assert.equal(ours("Say hi").model, "fake-model");
  assert.equal(ours("Say hi").max_tokens, 64);
  assert.deepEqual(ours("Say hi").messages, [{ role: "user", content: "Say hi" }]);

  // An explicit model id skips the /v1/models discovery call: with model
  // listing broken, the named request still succeeds (an unnamed one fails).
  seen.modelsBroken = true;
  const named = await post("qt", { prompt: "Again", modelId: "other-model", system: "Be terse" });
  assert.equal(named.status, 200);
  seen.modelsBroken = false;
  assert.deepEqual(ours("Again").messages, [
    { role: "system", content: "Be terse" },
    { role: "user", content: "Again" },
  ]);

  // Validation: unconfigured port, empty and oversized prompts, unknown unit.
  assert.equal((await post("qt", { prompt: "x", port: llmPort + 1 })).status, 400);
  assert.equal((await post("qt", { prompt: "   " })).status, 400);
  assert.equal((await post("qt", { prompt: "x".repeat(4001) })).status, 400);
  assert.equal((await post("nope", { prompt: "x" })).status, 404);
  assert.equal(ours("x"), undefined, "rejected requests never reach the model");
});
