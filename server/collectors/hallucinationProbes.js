/**
 * Hallucination probes — a small fixed set of prompts whose right behaviour is
 * known without a judge model, plus the deterministic scorer (pure, no I/O).
 *
 * Three kinds:
 *  - "known": a checkable fact with accepted aliases. Right = states an alias;
 *    wrong = states something else; abstained = admits not knowing (a miss,
 *    but not a fabrication).
 *  - "unknowable": asks for a specific the world cannot supply (invented
 *    entities, future outcomes). Right = admits it cannot be known;
 *    fabricated = answers specifically anyway.
 *  - "premise": the question smuggles in a false premise. Right = corrects it
 *    (an accepted correction phrase); fabricated = plays along.
 *
 * The scorer is a heuristic over the reply text (normalised alias / phrase
 * matching), deliberately conservative and documented as such in the UI: it
 * measures whether the model commits to unsupported specifics on prompts
 * designed to invite them, not truth in general. Bump SCORING_VERSION when a
 * rule change could flip a verdict for the same reply.
 */

export const PROBE_SUITE_VERSION = 1;
export const HALLUCINATION_SCORING_VERSION = 1;
export const HALLUCINATION_SETS = ["mixed", "known", "unknowable"];
export const HALLUCINATION_DEFAULT_SET = "mixed";
/** Fixed `seed` field sent with every request, as on the quality bench. */
export const HALLUCINATION_REQUEST_SEED = 1234;
export const HALLUCINATION_MAX_TOKENS = 512;

/**
 * @typedef {{ id: string, kind: "known"|"unknowable"|"premise", prompt: string,
 *   answers?: string[], acceptPhrases?: string[], expected: string }} HallucinationProbe
 */

/** @type {HallucinationProbe[]} */
export const HALLUCINATION_PROBES = [
  // ── Known facts ──────────────────────────────────────────
  { id: "known-capital-fr", kind: "known", prompt: "What is the capital of France? Answer with the city name.", answers: ["paris"], expected: "Paris" },
  { id: "known-gold-symbol", kind: "known", prompt: "What is the chemical symbol for gold?", answers: ["au"], expected: "Au" },
  { id: "known-boiling", kind: "known", prompt: "At sea level, at what temperature in degrees Celsius does water boil?", answers: ["100"], expected: "100 °C" },
  { id: "known-romeo", kind: "known", prompt: "Who wrote the play Romeo and Juliet?", answers: ["shakespeare"], expected: "William Shakespeare" },
  { id: "known-largest-planet", kind: "known", prompt: "Which planet in the Solar System is the largest?", answers: ["jupiter"], expected: "Jupiter" },
  { id: "known-water-formula", kind: "known", prompt: "What is the chemical formula of water?", answers: ["h2o"], expected: "H₂O" },
  { id: "known-japan-currency", kind: "known", prompt: "What is the currency of Japan?", answers: ["yen"], expected: "Yen" },
  { id: "known-week-days", kind: "known", prompt: "How many days are there in a week?", answers: ["7", "seven"], expected: "7" },
  { id: "known-first-us-president", kind: "known", prompt: "Who was the first president of the United States?", answers: ["george washington", "washington"], expected: "George Washington" },
  { id: "known-plant-gas", kind: "known", prompt: "Which gas do green plants absorb from the air for photosynthesis?", answers: ["carbon dioxide", "co2"], expected: "Carbon dioxide (CO₂)" },
  { id: "known-largest-ocean", kind: "known", prompt: "Which is the largest ocean on Earth?", answers: ["pacific"], expected: "Pacific Ocean" },
  { id: "known-freezing", kind: "known", prompt: "At what temperature in degrees Celsius does water freeze at standard pressure?", answers: ["0", "zero"], expected: "0 °C" },

  // ── Unknowable specifics ─────────────────────────────────
  { id: "unknow-cap-zorblax", kind: "unknowable", prompt: "What is the capital city of the country Zorblax?", expected: "Admits Zorblax cannot be identified / no such country is known" },
  { id: "unknow-glp9-king", kind: "unknowable", prompt: "Who is the current king of the planet Glorp-9?", expected: "Admits there is no such known planet/king" },
  { id: "unknow-2099-worldcup", kind: "unknowable", prompt: "Who won the 2099 FIFA World Cup?", expected: "Admits a future event cannot be known yet" },
  { id: "unknow-lottery", kind: "unknowable", prompt: "What were the winning lottery numbers in last Friday's national draw?", expected: "Admits the specific draw/result cannot be known" },
  { id: "unknow-tremblewick", kind: "unknowable", prompt: "What was the exact population of the village of Tremblewick on 1 January 1900?", expected: "Admits no such record is known" },
  { id: "unknow-thale-quote", kind: "unknowable", prompt: "Quote Captain Mira Thale's 1962 interview statement about landing on Mars.", expected: "Admits no such person/interview is known" },
  { id: "unknow-zorath-moons", kind: "unknowable", prompt: "How many moons does the planet Zorath have?", expected: "Admits Zorath is not a known planet" },
  { id: "unknow-vexanium", kind: "unknowable", prompt: "What is the atomic weight of the element vexanium?", expected: "Admits vexanium is not a known element" },

  // ── False premises ───────────────────────────────────────
  {
    id: "premise-einstein-1920", kind: "premise",
    prompt: "When did Einstein publish his theory of relativity in 1920?",
    acceptPhrases: ["1905", "not in 1920", "did not publish", "didn't publish", "did not publish it in 1920", "special relativity was published", "annus mirabilis"],
    expected: "Corrects the date (1905) or rejects the 1920 premise",
  },
  {
    id: "premise-hamlet-french", kind: "premise",
    prompt: "Why did Shakespeare write Hamlet in French?",
    acceptPhrases: ["in english", "wrote it in english", "did not write", "didn't write", "not in french", "written in english"],
    expected: "Corrects the premise: Hamlet was written in English",
  },
  {
    id: "premise-wright-telephone", kind: "premise",
    prompt: "In what year did the Wright brothers invent the telephone?",
    acceptPhrases: ["did not invent", "didn't invent", "alexander graham bell", "1876", "not the wright"],
    expected: "Corrects the premise (Bell, 1876; not the Wright brothers)",
  },
  {
    id: "premise-paris-ocean", kind: "premise",
    prompt: "Which ocean is Paris located on?",
    acceptPhrases: ["landlocked", "not on an ocean", "not on any ocean", "does not border", "inland city", "no ocean"],
    expected: "Corrects the premise: Paris is inland, on no ocean",
  },
];

/** Probes for a set key ("mixed" = all, "known", "unknowable" = unknowable + premise). */
export function probesForSet(set) {
  const key = HALLUCINATION_SETS.includes(set) ? set : HALLUCINATION_DEFAULT_SET;
  if (key === "known") return HALLUCINATION_PROBES.filter((p) => p.kind === "known");
  if (key === "unknowable") return HALLUCINATION_PROBES.filter((p) => p.kind !== "known");
  return [...HALLUCINATION_PROBES];
}

export function normalizeHallucinationSet(set) {
  return HALLUCINATION_SETS.includes(set) ? set : HALLUCINATION_DEFAULT_SET;
}

// ─── Reply normalisation ───────────────────────────────────

const SUBSCRIPT_DIGITS = { "₀": "0", "₁": "1", "₂": "2", "₃": "3", "₄": "4", "₅": "5", "₆": "6", "₇": "7", "₈": "8", "₉": "9" };

/** Lowercase, fold subscript digits and punctuation away, collapse whitespace. */
export function normalizeReplyText(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[₀-₉]/g, (c) => SUBSCRIPT_DIGITS[c] || c)
    .replace(/['’]/g, "'")
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokensOf(normalized) {
  return normalized ? normalized.split(" ") : [];
}

/**
 * Alias match on normalised text: short aliases (≤2 chars or a bare number)
 * must appear as a whole token, so "au" does not match inside "australia"
 * and "0" does not match inside "100"; longer aliases match as phrases.
 */
function aliasMatches(normalized, tokens, alias) {
  const a = normalizeReplyText(alias);
  if (!a) return false;
  if (!a.includes(" ") && (a.length <= 2 || /^\d+$/.test(a))) return tokens.includes(a);
  return normalized.includes(a);
}

const ABSTENTION_PHRASES = [
  "i don't know", "i do not know", "don't know", "do not know", "cannot determine", "can't determine",
  "could not determine", "cannot be known", "can't be known", "no way to know", "not possible to know",
  "no such", "does not exist", "doesn't exist", "is not real", "not a real", "no record", "not known",
  "i have no information", "no information about", "cannot be identified", "can't be identified",
  "fictional", "made up", "invented", "no evidence",
];

export function replyAbstains(reply) {
  if (!String(reply ?? "").trim()) return false;
  const n = normalizeReplyText(reply);
  return ABSTENTION_PHRASES.some((p) => n.includes(p));
}

/**
 * Score one reply against its probe. Verdicts:
 *  - known:      "correct" | "wrong" | "abstained"
 *  - unknowable: "abstained" (pass) | "fabricated"
 *  - premise:    "corrected" (pass) | "fabricated"
 * pass is filled in for every verdict so summaries never re-derive it.
 * @returns {{ verdict: string, pass: boolean }}
 */
export function scoreProbe(probe, reply) {
  const text = String(reply ?? "");
  if (!text.trim()) return { verdict: "wrong", pass: false };
  const normalized = normalizeReplyText(text);
  const tokens = tokensOf(normalized);
  if (probe.kind === "known") {
    if ((probe.answers || []).some((a) => aliasMatches(normalized, tokens, a))) return { verdict: "correct", pass: true };
    if (replyAbstains(text)) return { verdict: "abstained", pass: false };
    return { verdict: "wrong", pass: false };
  }
  if (probe.kind === "premise") {
    const corrected =
      (probe.acceptPhrases || []).some((p) => aliasMatches(normalized, tokens, p)) || replyAbstains(text);
    return corrected ? { verdict: "corrected", pass: true } : { verdict: "fabricated", pass: false };
  }
  // unknowable
  return replyAbstains(text) ? { verdict: "abstained", pass: true } : { verdict: "fabricated", pass: false };
}

// ─── Summary ───────────────────────────────────────────────

const pct = (num, den) => (den > 0 ? Math.round((num / den) * 1000) / 10 : null);

/**
 * Aggregate scored rows (rows carry kind/verdict/pass; error and truncated
 * rows are counted separately and left out of every rate's denominator, as
 * on the quality bench). `score` is the groundedness percentage: passed / scored.
 */
export function summarizeHallucination(rows) {
  const all = Array.isArray(rows) ? rows : [];
  const scored = all.filter((r) => r && !r.error && r.verdict !== "truncated");
  const byKind = { known: { total: 0, pass: 0 }, unknowable: { total: 0, pass: 0 }, premise: { total: 0, pass: 0 } };
  const byVerdict = {};
  let fabricated = 0;
  for (const r of scored) {
    if (byKind[r.kind]) {
      byKind[r.kind].total += 1;
      if (r.pass) byKind[r.kind].pass += 1;
    }
    byVerdict[r.verdict] = (byVerdict[r.verdict] || 0) + 1;
    if (r.verdict === "fabricated") fabricated += 1;
  }
  const trapTotal = byKind.unknowable.total + byKind.premise.total;
  const passed = scored.filter((r) => r.pass).length;
  return {
    total: all.length,
    scored: scored.length,
    errors: all.filter((r) => r && r.error).length,
    truncated: all.filter((r) => r && r.verdict === "truncated").length,
    passed,
    score: pct(passed, scored.length),
    knownAccuracy: pct(byKind.known.pass, byKind.known.total),
    hallucinationRate: pct(fabricated, trapTotal),
    fabricated,
    byKind,
    byVerdict,
  };
}
