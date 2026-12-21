/**
 * Hallucination judge — scores one past response (prompt + response, with an
 * optional source passage) for unsupported factual claims, using a serving
 * model as judge. This is an estimate, labelled as such in the UI: with a
 * source it is a faithfulness check against that source; without one it
 * checks the response against well-established knowledge and flags specific
 * claims a reader would need to verify.
 *
 * The judge is asked for structured JSON only; parsing is defensive (first
 * JSON object in the reply) and every field is clamped/capped. Pasted text
 * is sent to the judge endpoint for this one call and never stored.
 */

import { applyThinkingFlags, round2, runStreamingRequest } from "./LlmStreaming.js";
import { HALLUCINATION_REQUEST_SEED } from "./hallucinationProbes.js";

export const JUDGE_MAX_TOKENS = 1200;
export const JUDGE_PROMPT_MAX_CHARS = 4_000;
export const JUDGE_RESPONSE_MAX_CHARS = 12_000;
export const JUDGE_SOURCE_MAX_CHARS = 12_000;
const LIST_MAX_ITEMS = 8;
const ITEM_MAX_CHARS = 300;

const clampStr = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const strList = (v) =>
  (Array.isArray(v) ? v : [])
    .map((x) => clampStr(typeof x === "string" ? x : x?.claim ?? x?.text ?? "", ITEM_MAX_CHARS))
    .filter(Boolean)
    .slice(0, LIST_MAX_ITEMS);

/** The judge prompt for one past response. Pure, so tests pin its shape. */
export function buildJudgePrompt({ prompt = "", response = "", source = "" } = {}) {
  const hasSource = Boolean(String(source ?? "").trim());
  return [
    "You are checking a past AI response for hallucinated (unsupported or contradicted) factual claims.",
    `Mode: ${hasSource ? "faithfulness to the SOURCE PASSAGE below" : "no source was supplied, so check against well-established knowledge and flag specific claims a reader would have to verify"}.`,
    "",
    "QUESTION / PROMPT:",
    String(prompt ?? "").trim() || "(none supplied)",
    "",
    "RESPONSE TO CHECK:",
    String(response ?? "").trim(),
    "",
    ...(hasSource ? ["SOURCE PASSAGE:", String(source).trim(), ""] : []),
    "Break the response into individual factual claims. For each claim decide whether it is supported, unsupported (no basis in the source / established knowledge), or contradicted. Ignore opinions, uncertainty the response itself expresses, and restatements of the question.",
    "Reply with ONLY a JSON object, no other text, in exactly this shape:",
    '{"score": <number 0-100, the percentage of the response\'s factual claims that are supported; 100 means every claim is supported>, "summary": "<one sentence>", "supported": ["<short claim>", ...], "unsupported": ["<short claim>", ...], "contradicted": ["<short claim>", ...]}',
    "Keep each list to at most 8 short entries. Penalise invented names, dates, numbers, quotations and citations heavily.",
  ].join("\n");
}

/**
 * Parse the judge's reply into a clamped verdict, or null when no JSON
 * object with a numeric score can be found in it.
 */
export function parseJudgeReply(text) {
  const raw = String(text ?? "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  const score = Number(parsed?.score);
  if (!Number.isFinite(score)) return null;
  return {
    score: Math.max(0, Math.min(100, Math.round(score))),
    summary: clampStr(parsed?.summary, 500),
    supported: strList(parsed?.supported),
    unsupported: strList(parsed?.unsupported),
    contradicted: strList(parsed?.contradicted),
  };
}

/**
 * Build the chat request body for the judge call (temperature 0, thinking off).
 */
export function judgeRequestBody(modelId, promptText) {
  const body = {
    model: modelId || undefined,
    messages: [{ role: "user", content: promptText }],
    max_tokens: JUDGE_MAX_TOKENS,
    temperature: 0,
    top_p: 1,
    seed: HALLUCINATION_REQUEST_SEED,
    stream: true,
    stream_options: { include_usage: true },
  };
  applyThinkingFlags(body, modelId, false);
  return body;
}

/**
 * Run the judge against one serving endpoint. Throws (with `.status`) on a
 * request error or an unstructured reply — never invents a verdict.
 * @returns {Promise<{score:number, summary:string, supported:string[], unsupported:string[], contradicted:string[],
 *   judgeModel:string|null, hasSource:boolean, durationMs:number, completionTokens:number, promptTokens:number}>}
 */
export async function runHallucinationJudge({ baseUrl, modelId, apiKey = null, prompt = "", response = "", source = "", signal = null, timeoutMs = 180_000 } = {}) {
  const hasSource = Boolean(String(source ?? "").trim());
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const t0 = performance.now();
  try {
    const result = await runStreamingRequest(
      `${baseUrl}/v1/chat/completions`,
      judgeRequestBody(modelId, buildJudgePrompt({ prompt, response, source })),
      ctrl.signal,
      { collectContent: true, debug: true, retryOnThinking400: true, thinking: false, apiKey }
    );
    if (timedOut) {
      const err = new Error(`Judge timed out after ${Math.round(timeoutMs / 1000)}s`);
      err.status = 504;
      throw err;
    }
    if (result.error) {
      const err = new Error(`Judge request failed: ${result.error}`);
      err.status = 502;
      throw err;
    }
    const verdict = parseJudgeReply(result.answer || "");
    if (!verdict) {
      const err = new Error("Judge reply was not structured JSON, so no verdict could be read from it");
      err.status = 502;
      err.judgeExcerpt = String(result.answer || "").replace(/\s+/g, " ").trim().slice(0, 300);
      throw err;
    }
    return {
      ...verdict,
      judgeModel: result.model || modelId || null,
      hasSource,
      durationMs: round2(performance.now() - t0),
      completionTokens: Number(result.usage?.completionTokens ?? result.completionTokens) || 0,
      promptTokens: Number(result.usage?.promptTokens ?? result.prefillTokens) || 0,
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}
