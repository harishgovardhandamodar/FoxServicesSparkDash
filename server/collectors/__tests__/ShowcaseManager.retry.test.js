/**
 * ShowcaseManager empty-text retry: some backends (vLLM serving reasoning
 * GGUFs) swallow streamed deltas when the fill-to-max prompt runs to the
 * token cap — usage reports hundreds of tokens but every chunk is empty,
 * leaving blank "completed" cards. The manager must retry once with the
 * plain prompt and without the force fields, and capture that text.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { ShowcaseManager } from "../ShowcaseManager.js";

async function until(pred, ms = 8000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 15));
  }
}

function sse(res, chunks) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  res.end("data: [DONE]\n\n");
}

test("a silently-empty stream is retried without the fill suffix and captures text", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "showcase-retry-"));
  const mgr = new ShowcaseManager(path.join(dir, "hist.json"));
  const requests = [];
  const srv = http.createServer((req, res) => {
    if (req.url !== "/v1/chat/completions") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = JSON.parse(raw);
      requests.push(body);
      const prompt = body.messages?.[0]?.content ?? "";
      if (prompt.includes("maximum output length")) {
        // The axiom-style swallow: one final empty chunk, usage claims 512.
        sse(res, [{
          id: "x", model: "fake", choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 80, completion_tokens: 512, total_tokens: 592 },
        }]);
      } else {
        sse(res, [
          { id: "x", model: "fake", choices: [{ index: 0, delta: { content: "Hello " }, finish_reason: null }] },
          { id: "x", model: "fake", choices: [{ index: 0, delta: { content: "world" }, finish_reason: null }] },
          {
            id: "x", model: "fake",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          },
        ]);
      }
    });
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  try {
    const started = mgr.start({
      sparkId: "s1",
      lanIp: "127.0.0.1",
      port: srv.address().port,
      modelId: "fake",
      maxTokens: 512,
      temperature: 0.7,
      thinking: false,
      prompts: ["Say hello"],
    });
    await until(() => !mgr.activeBySpark.has("s1"));
    const done = mgr.getSession("s1", started.sessionId) || mgr.getHistorySession("s1", started.sessionId);
    assert.equal(done.status, "completed");
    assert.equal(done.streams[0].content, "Hello world");
    assert.equal(requests.length, 2);
    // The retry dropped the fill instruction and the vLLM force fields.
    assert.ok(!requests[1].messages[0].content.includes("maximum output length"));
    assert.equal(requests[1].min_tokens, undefined);
    assert.equal(requests[1].ignore_eos, undefined);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
