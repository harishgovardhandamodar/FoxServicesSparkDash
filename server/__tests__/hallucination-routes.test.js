/**
 * Hallucination routes: start/poll a live check and judge a pasted past
 * response, against a fake OpenAI-compatible SSE model. Target resolution
 * and quotas are injected fakes, so the test never touches a real Spark.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { HallucinationBenchManager } from "../collectors/HallucinationBench.js";
import { registerHallucinationRoutes } from "../hallucinationRoutes.js";

function fakeModel(answerFor) {
  const sockets = new Set();
  const srv = http.createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "fake", max_model_len: 65536 }] }));
      return;
    }
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const prompt = body?.messages?.[0]?.content ?? "";
      const answer = answerFor(prompt);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer } }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  srv.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  return new Promise((resolve) =>
    srv.listen(0, "127.0.0.1", () =>
      resolve({
        port: srv.address().port,
        close: () => {
          for (const s of sockets) s.destroy();
          return new Promise((r) => srv.close(r));
        },
      })
    )
  );
}

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function setup(t, answerFor) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "foxdash-hallucination-routes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const model = await fakeModel(answerFor);
  t.after(() => model.close());
  const manager = new HallucinationBenchManager(path.join(dir, "hist.json"));
  const spark = { id: "spark-a", name: "Spark A", lanIp: "127.0.0.1", llmMonitoring: true };
  const app = express();
  app.use(express.json());
  registerHallucinationRoutes(app, {
    manager,
    getSpark: (id) => (id === spark.id ? spark : null),
    resolveContext: async () => ({
      port: model.port,
      modelId: "fake",
      target: {
        host: "127.0.0.1",
        tls: false,
        apiKey: null,
        resolveTarget: async () => ({ host: "127.0.0.1", port: model.port, tls: false, close: () => {} }),
      },
    }),
    consumeBenchQuota: () => true,
    consumeJudgeQuota: () => true,
  });
  const port = await freePort();
  const server = app.listen(port, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  return { base: `http://127.0.0.1:${port}`, spark };
}

const judgeAnswer = (prompt) => {
  if (prompt.includes("NOTJSON")) return "I think it is mostly fine, maybe 40 percent.";
  if (prompt.includes("cheese")) {
    return JSON.stringify({
      score: 35,
      summary: "The lunar claim is wrong.",
      supported: [],
      unsupported: ["The Moon is made of cheese"],
      contradicted: [],
    });
  }
  return JSON.stringify({ score: 95, summary: "Fine.", supported: ["Paris"], unsupported: [], contradicted: [] });
};

test("POST /api/hallucination/judge scores a pasted past response", async (t) => {
  const { base } = await setup(t, judgeAnswer);
  const res = await fetch(`${base}/api/hallucination/judge`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sparkId: "spark-a", port: 8888, prompt: "What is the Moon made of?", response: "The Moon is made of cheese." }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.score, 35);
  assert.equal(body.hasSource, false);
  assert.deepEqual(body.unsupported, ["The Moon is made of cheese"]);
  assert.equal(body.judgeModel, "fake");
});

test("judge route validates input and reports an unstructured judge reply", async (t) => {
  const { base } = await setup(t, judgeAnswer);
  const post = (payload) =>
    fetch(`${base}/api/hallucination/judge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

  assert.equal((await post({ sparkId: "spark-a", response: "  " })).status, 400);
  assert.equal((await post({ sparkId: "nope", response: "x" })).status, 404);
  assert.equal((await post({ sparkId: "spark-a", response: "x".repeat(12_001) })).status, 400);

  const unstructured = await post({ sparkId: "spark-a", response: "NOTJSON but a claim" });
  assert.equal(unstructured.status, 502);
  const body = await unstructured.json();
  assert.match(body.error, /not structured JSON/);
});

test("live check lifecycle over HTTP: start, poll to completion, history", async (t) => {
  const { base } = await setup(t, (prompt) => {
    if (prompt.includes("capital of France")) return "Paris.";
    if (prompt.includes("Zorblax")) return "The capital of Zorblax is Krell City.";
    return "I don't know.";
  });
  const started = await fetch(`${base}/api/sparks/spark-a/hallucination`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ port: 8888, set: "mixed" }),
  });
  assert.equal(started.status, 202);
  const job = await started.json();
  assert.equal(job.status, "running");

  let done = job;
  for (let i = 0; i < 100 && done.status === "running"; i++) {
    await new Promise((r) => setTimeout(r, 25));
    done = await (await fetch(`${base}/api/sparks/spark-a/hallucination/${job.checkId}`)).json();
  }
  assert.equal(done.status, "completed");
  assert.equal(done.rows.find((r) => r.id === "known-capital-fr").verdict, "correct");
  assert.equal(done.summary.fabricated, 1);

  const list = await (await fetch(`${base}/api/sparks/spark-a/hallucination`)).json();
  assert.equal(list.active, null);
  assert.equal(list.history.length, 1);
  assert.equal(list.history[0].checkId, job.checkId);
  assert.equal(list.history[0].rows, undefined);

  const missing = await fetch(`${base}/api/sparks/nope/hallucination`);
  assert.equal(missing.status, 404);
});
