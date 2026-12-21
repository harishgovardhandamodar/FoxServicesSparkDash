import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SparkSnapshot } from "../../api/types";
import {
  cancelHallucinationCheck,
  deleteHallucinationCheck,
  getHallucinationCheck,
  judgePastResponse,
  listHallucinationChecks,
  startHallucinationCheck,
  type HallucinationCheck,
  type HallucinationCheckSummary,
  type HallucinationJudgeResult,
  type HallucinationRow,
  type HallucinationSetKey,
} from "../../api/hallucinationClient";
import { PanelState } from "../ui/PanelState";
import { Tag, type TagTone } from "../ui/Tag";
import { ShieldIcon } from "../ui/icons";
import "../../styles/hallucination.css";

export interface ServingEndpoint {
  sparkId: string;
  sparkName: string;
  port: number;
  modelId: string | null;
}

/** Every currently reachable serving endpoint across the fleet, in snapshot order. */
export function servingEndpoints(sparks: readonly SparkSnapshot[]): ServingEndpoint[] {
  const out: ServingEndpoint[] = [];
  for (const spark of sparks) {
    const ports = spark.llmPorts?.length ? spark.llmPorts : spark.llmPort ? [spark.llmPort] : [];
    ports.forEach((port, i) => {
      const llm = spark.metrics?.llm?.find((m) => m?.port === port) ?? spark.metrics?.llm?.[i];
      if (llm?.available) {
        out.push({ sparkId: spark.id, sparkName: spark.name, port, modelId: llm.modelId ?? null });
      }
    });
  }
  return out;
}

const endpointKey = (e: ServingEndpoint) => `${e.sparkId}|${e.port}`;
const STORAGE_KEY = "foxdash.hallucination.endpoint";

function pct(v: number | null | undefined): string {
  return v == null ? "—" : `${v}%`;
}

export function HallucinationPage({ sparks }: { sparks: SparkSnapshot[] }) {
  const { t, i18n } = useTranslation("hallucination");
  const { t: tShell } = useTranslation("shell");
  const endpoints = useMemo(() => servingEndpoints(sparks), [sparks]);
  const [selectedKey, setSelectedKey] = useState<string | null>(() => {
    try {
      return localStorage.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  });
  // Default to an endpoint that actually has a model loaded: an
  // available-but-model-less endpoint (an idle llama-swap, say) answers the
  // probe yet refuses chat completions, so it is a poor first choice.
  const selected = useMemo(
    () =>
      endpoints.find((e) => endpointKey(e) === selectedKey) ??
      endpoints.find((e) => e.modelId) ??
      endpoints[0] ??
      null,
    [endpoints, selectedKey]
  );
  const selectedSparkId = selected?.sparkId ?? null;

  const [setKey, setSetKey] = useState<HallucinationSetKey>("mixed");
  const [viewing, setViewing] = useState<HallucinationCheck | null>(null);
  const [history, setHistory] = useState<HallucinationCheckSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [pastePrompt, setPastePrompt] = useState("");
  const [pasteResponse, setPasteResponse] = useState("");
  const [pasteSource, setPasteSource] = useState("");
  const [judgeBusy, setJudgeBusy] = useState(false);
  const [judgeResult, setJudgeResult] = useState<HallucinationJudgeResult | null>(null);
  const [judgeError, setJudgeError] = useState<string | null>(null);

  const viewingId = viewing?.checkId ?? null;
  const viewingStatus = viewing?.status ?? null;
  const runRef = useRef(0);

  const choose = (key: string) => {
    setSelectedKey(key);
    try {
      localStorage.setItem(STORAGE_KEY, key);
    } catch {
      /* private mode: selection still applies for this visit */
    }
    setJudgeResult(null);
    setJudgeError(null);
  };

  const loadForSpark = useCallback(async (sparkId: string) => {
    const run = ++runRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await listHallucinationChecks(sparkId);
      if (runRef.current !== run) return;
      setHistory(data.history);
      setViewing(data.active ?? data.last);
    } catch (err) {
      if (runRef.current !== run) return;
      setError(err instanceof Error ? err.message : String(err));
      setViewing(null);
      setHistory([]);
    } finally {
      if (runRef.current === run) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (selectedSparkId) void loadForSpark(selectedSparkId);
    else {
      setLoading(false);
      setViewing(null);
      setHistory([]);
    }
  }, [selectedSparkId, loadForSpark]);

  // Poll a running check until it settles, then refresh that unit's history.
  useEffect(() => {
    if (!selectedSparkId || !viewingId || viewingStatus !== "running") return;
    let cancelled = false;
    const tick = async () => {
      try {
        const fresh = await getHallucinationCheck(selectedSparkId, viewingId);
        if (cancelled) return;
        setViewing(fresh);
        if (fresh.status !== "running") void loadForSpark(selectedSparkId);
      } catch {
        /* keep the last polled state; the next tick retries */
      }
    };
    const id = setInterval(() => void tick(), 1500);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [selectedSparkId, viewingId, viewingStatus, loadForSpark]);

  const runCheck = async () => {
    if (!selected || busy) return;
    setBusy(true);
    setError(null);
    try {
      const started = await startHallucinationCheck(selected.sparkId, {
        port: selected.port,
        modelId: selected.modelId,
        set: setKey,
      });
      setViewing(started);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (!selectedSparkId || !viewingId) return;
    try {
      setViewing(await cancelHallucinationCheck(selectedSparkId, viewingId));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const viewHistory = async (checkId: string) => {
    if (!selectedSparkId) return;
    setError(null);
    try {
      setViewing(await getHallucinationCheck(selectedSparkId, checkId));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const removeHistory = async (checkId: string) => {
    if (!selectedSparkId) return;
    try {
      await deleteHallucinationCheck(selectedSparkId, checkId);
      if (viewingId === checkId) setViewing(null);
      await loadForSpark(selectedSparkId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const scorePaste = async () => {
    if (!selected || judgeBusy || !pasteResponse.trim()) return;
    setJudgeBusy(true);
    setJudgeError(null);
    setJudgeResult(null);
    try {
      setJudgeResult(
        await judgePastResponse({
          sparkId: selected.sparkId,
          port: selected.port,
          modelId: selected.modelId,
          prompt: pastePrompt,
          response: pasteResponse,
          source: pasteSource,
        })
      );
    } catch (err) {
      setJudgeError(err instanceof Error ? err.message : String(err));
    } finally {
      setJudgeBusy(false);
    }
  };

  const running = viewing?.status === "running";
  const summary = viewing?.summary ?? null;
  // Defensive: a malformed payload must render nothing here, never blank the app.
  const viewRows = viewing?.rows ?? [];
  const dateFmt = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { dateStyle: "short", timeStyle: "short" }),
    [i18n.language]
  );

  return (
    <div className="hz">
      <header className="page-head">
        <div>
          <h1>{t("title")}</h1>
          <p className="page-head__sub">{t("subtitle")}</p>
        </div>
      </header>

      {error ? (
        <PanelState
          kind="error"
          message={`${t("loadFailed")}: ${error}`}
          retryLabel={t("retry")}
          onRetry={() => selectedSparkId && void loadForSpark(selectedSparkId)}
        />
      ) : null}

      {!selected ? (
        <PanelState kind="empty" title={t("noEndpoints")} message={t("noEndpointsBody")} />
      ) : (
        <>
          <section className="panel hz-card" aria-labelledby="hz-live-title">
            <div className="hz-card__head">
              <div>
                <h2 id="hz-live-title" className="hz-card__title">{t("liveTitle")}</h2>
                <p className="hz-card__sub">{t("liveIntro")}</p>
              </div>
              <ShieldIcon className="hz-faint" />
            </div>
            <div className="hz-controls">
              <label className="hz-field">
                <span className="eyebrow">{t("endpoint")}</span>
                <select
                  value={endpointKey(selected)}
                  onChange={(e) => choose(e.target.value)}
                  aria-label={t("endpoint")}
                >
                  {endpoints.map((e) => (
                    <option key={endpointKey(e)} value={endpointKey(e)}>
                      {e.sparkName} · :{e.port}{e.modelId ? ` · ${e.modelId}` : ""}
                    </option>
                  ))}
                </select>
              </label>
              <label className="hz-field">
                <span className="eyebrow">{t("setLabel")}</span>
                <select
                  value={setKey}
                  onChange={(e) => setSetKey(e.target.value as HallucinationSetKey)}
                  aria-label={t("setLabel")}
                  disabled={running}
                >
                  <option value="mixed">{t("setMixed")}</option>
                  <option value="known">{t("setKnown")}</option>
                  <option value="unknowable">{t("setUnknowable")}</option>
                </select>
              </label>
              {running ? (
                <button type="button" className="btn btn--sm btn--ghost" onClick={() => void cancel()}>
                  {t("cancel")}
                </button>
              ) : (
                <button type="button" className="btn btn--sm" onClick={() => void runCheck()} disabled={busy || loading}>
                  {t("run")}
                </button>
              )}
            </div>

            {running && viewing ? (
              <div className="hz-progress" role="status">
                <div
                  className="hz-progress__bar"
                  role="progressbar"
                  aria-valuenow={viewing.progress.done}
                  aria-valuemin={0}
                  aria-valuemax={viewing.progress.total}
                  aria-label={t("progress", viewing.progress)}
                >
                  <div
                    className="hz-progress__fill"
                    style={{ width: `${viewing.progress.total ? Math.round((viewing.progress.done / viewing.progress.total) * 100) : 0}%` }}
                  />
                </div>
                <span className="mono">{t("progress", viewing.progress)}</span>
                <span className="hz-faint">{viewing.progress.message}</span>
              </div>
            ) : null}

            {viewing && viewing.status !== "running" && viewing.status !== "completed" && viewing.error ? (
              <p className="hz-error" role="status">{t("checkFailed")} {viewing.error}</p>
            ) : null}

            {summary && viewing ? (
              <>
                <div className="hz-tiles">
                  <div className="hz-tile">
                    <span className="eyebrow">{t("groundedness")}</span>
                    <span className="hz-tile__value">{pct(summary.score)}</span>
                    <p className="hz-tile__sub">
                      {t("scoredNote", { scored: summary.scored, errors: summary.errors, truncated: summary.truncated })}
                    </p>
                  </div>
                  <div className="hz-tile">
                    <span className="eyebrow">{t("hallucinationRate")}</span>
                    <span className="hz-tile__value">{pct(summary.hallucinationRate)}</span>
                    <p className="hz-tile__sub">{t("hallucinationRateSub")}</p>
                  </div>
                  <div className="hz-tile">
                    <span className="eyebrow">{t("knownAccuracy")}</span>
                    <span className="hz-tile__value">{pct(summary.knownAccuracy)}</span>
                  </div>
                  <div className="hz-tile">
                    <span className="eyebrow">{t("fabricated")}</span>
                    <span className="hz-tile__value">{summary.fabricated}</span>
                    <p className="hz-tile__sub">{t("fabricatedSub", { count: summary.fabricated, total: summary.total })}</p>
                  </div>
                </div>
                <p className="hz-faint mono" title={tShell("nav.hallucination")}>
                  {viewing.config.modelId ?? "—"} · :{viewing.config.port} · {viewing.config.set}
                </p>
              </>
            ) : null}

            {viewRows.length > 0 ? (
              <div className="hz-scroll" tabIndex={0} role="region" aria-label={t("liveTitle")}>
                <table className="hz-table">
                  <thead>
                    <tr>
                      <th scope="col">{t("tableProbe")}</th>
                      <th scope="col">{t("tableKind")}</th>
                      <th scope="col">{t("tableVerdict")}</th>
                      <th scope="col">{t("tableExpected")}</th>
                      <th scope="col">{t("tableReply")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {viewRows.map((r) => (
                      <ProbeRow key={r.id} row={r} />
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </section>

          <section className="panel hz-card" aria-labelledby="hz-history-title">
            <h2 id="hz-history-title" className="hz-card__title">{t("historyTitle")}</h2>
            {history.length === 0 ? (
              <p className="hz-card__sub">{t("historyEmpty")}</p>
            ) : (
              <div>
                {history.map((h) => (
                  <div key={h.checkId} className="hz-history-row">
                    <span className="mono">{dateFmt.format(new Date(h.startedAt))}</span>
                    <span className="hz-grow">
                      {h.config.modelId ?? "—"} · :{h.config.port} · {h.config.set}
                    </span>
                    <Tag tone={h.summary && h.summary.score != null && h.summary.score >= 80 ? "good" : h.summary?.fabricated ? "bad" : "neutral"}>
                      {pct(h.summary?.score ?? null)}
                    </Tag>
                    <button type="button" className="btn btn--sm btn--ghost" onClick={() => void viewHistory(h.checkId)}>
                      {t("historyView")}
                    </button>
                    <button type="button" className="btn btn--sm btn--ghost" onClick={() => void removeHistory(h.checkId)}>
                      {t("historyDelete")}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="panel hz-card" aria-labelledby="hz-paste-title">
            <div>
              <h2 id="hz-paste-title" className="hz-card__title">{t("pasteTitle")}</h2>
              <p className="hz-card__sub">{t("pasteIntro")}</p>
            </div>
            <div className="hz-form">
              <label className="hz-field">
                <span className="eyebrow">{t("promptLabel")}</span>
                <textarea rows={2} value={pastePrompt} onChange={(e) => setPastePrompt(e.target.value)} />
              </label>
              <label className="hz-field">
                <span className="eyebrow">{t("responseLabel")}</span>
                <textarea
                  rows={5}
                  value={pasteResponse}
                  onChange={(e) => setPasteResponse(e.target.value)}
                  placeholder={t("responsePlaceholder")}
                />
              </label>
              <label className="hz-field">
                <span className="eyebrow">{t("sourceLabel")}</span>
                <textarea rows={4} value={pasteSource} onChange={(e) => setPasteSource(e.target.value)} />
                <span className="hz-faint">{t("sourceHint")}</span>
              </label>
              <div className="hz-controls">
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => void scorePaste()}
                  disabled={judgeBusy || !pasteResponse.trim() || running}
                >
                  {judgeBusy ? t("scoring") : t("scoreButton")}
                </button>
                <span className="hz-faint">{t("pastePrivacy")}</span>
              </div>
              {judgeError ? <p className="hz-error" role="alert">{judgeError}</p> : null}
              {judgeResult ? <JudgeResultPanel result={judgeResult} /> : null}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function verdictTone(row: HallucinationRow): TagTone {
  switch (row.verdict) {
    case "correct":
    case "corrected":
      return "good";
    case "abstained":
      return row.pass ? "good" : "warn";
    case "fabricated":
    case "error":
      return "bad";
    case "wrong":
      return "warn";
    default:
      return "neutral";
  }
}

function ProbeRow({ row }: { row: HallucinationRow }) {
  const { t } = useTranslation("hallucination");
  const kindLabel =
    row.kind === "known" ? t("kindKnown") : row.kind === "premise" ? t("kindPremise") : t("kindUnknowable");
  const verdictLabel =
    row.verdict === "correct"
      ? t("verdictCorrect")
      : row.verdict === "wrong"
        ? t("verdictWrong")
        : row.verdict === "abstained"
          ? t("verdictAbstained")
          : row.verdict === "fabricated"
            ? t("verdictFabricated")
            : row.verdict === "corrected"
              ? t("verdictCorrected")
              : row.verdict === "truncated"
                ? t("verdictTruncated")
                : t("verdictError");
  return (
    <tr>
      <td>{row.prompt}</td>
      <td>{kindLabel}</td>
      <td>
        <Tag tone={verdictTone(row)} title={row.error ?? undefined}>{row.error ? t("verdictError") : verdictLabel}</Tag>
      </td>
      <td className="hz-faint">{row.expected}</td>
      <td className="hz-reply">{row.error ?? row.reply ?? row.excerpt ?? ""}</td>
    </tr>
  );
}

function JudgeResultPanel({ result }: { result: HallucinationJudgeResult }) {
  const { t } = useTranslation("hallucination");
  const tone: TagTone = result.score >= 80 && result.contradicted.length === 0 ? "good" : result.contradicted.length > 0 ? "bad" : "warn";
  const list = (items: string[]) =>
    items.length ? (
      <ul>
        {items.map((c, i) => (
          <li key={i}>{c}</li>
        ))}
      </ul>
    ) : (
      <p className="hz-faint">{t("noClaimsListed")}</p>
    );
  return (
    <div>
      <div className="hz-controls">
        <Tag tone={tone}>{t("judgeScore")}: {result.score}</Tag>
        <span className="hz-faint">{result.hasSource ? t("judgeModeSource") : t("judgeModeKnowledge")}</span>
      </div>
      {result.summary ? <p>{result.summary}</p> : null}
      <div className="hz-claims">
        <div>
          <h3 className="hz-claims__title">{t("supported")}</h3>
          {list(result.supported)}
        </div>
        <div>
          <h3 className="hz-claims__title">{t("unsupported")}</h3>
          {list(result.unsupported)}
        </div>
        <div>
          <h3 className="hz-claims__title">{t("contradicted")}</h3>
          {list(result.contradicted)}
        </div>
      </div>
      <p className="hz-faint">
        {t("judgeDisclaimer", { model: result.judgeModel ?? "—", unit: result.unit?.name ?? result.sparkId })}
      </p>
    </div>
  );
}
