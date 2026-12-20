import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SparkSnapshot } from "../../api/types";
import { quickTestLlm, type QuickTestResult } from "../../api/client";
import { Panel } from "../ui/Panel";

/**
 * Quick test: send one sample chat completion to a model serving on this
 * unit (through the server's direct/tunnel target resolution) and show the
 * reply with latency and token usage. Load models with the launchers in the
 * LLM panels above; this widget only ever sends a single bounded request.
 */
export function QuickTestPanel({ spark }: { spark: SparkSnapshot }) {
  const { t } = useTranslation("spark");
  const ports = spark.llmPorts?.length ? spark.llmPorts : [spark.llmPort];
  const [port, setPort] = useState<number>(ports[0]);
  const [modelId, setModelId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [system, setSystem] = useState("");
  const [maxTokens, setMaxTokens] = useState("256");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<QuickTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const portIndex = ports.indexOf(port);
  // Match by the snapshot's own port (as SparkPage's LlmPanel does), falling
  // back to array position for servers that don't yet report `port`.
  const entry =
    spark.metrics.llm?.find((l) => l?.port != null && l.port === port) ??
    (portIndex >= 0 && spark.metrics.llm?.[portIndex]?.port == null ? spark.metrics.llm[portIndex] : undefined);
  const servedModels = entry?.available ? (entry.models?.length ? entry.models : entry.modelId ? [entry.modelId] : []) : [];

  // Fill the model field from the selected port's serving models without
  // clobbering anything the user typed (or cleared) in the meantime.
  const firstServed = servedModels[0] ?? "";
  useEffect(() => {
    if (firstServed) setModelId((cur) => cur || firstServed);
  }, [port, firstServed]);

  const samples = [t("quickTest.sampleHaiku"), t("quickTest.sampleExplain"), t("quickTest.sampleJson")];

  const run = async () => {
    setRunning(true);
    setError(null);
    setResult(null);
    try {
      const res = await quickTestLlm(spark.id, {
        port,
        modelId: modelId.trim() || undefined,
        prompt: prompt.trim(),
        system: system.trim() || undefined,
        maxTokens: Number(maxTokens) || 256,
      });
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  return (
    <Panel title={t("quickTest.title")} className="sp-quicktest">
      <p className="field-hint">{t("quickTest.help")}</p>
      <div className="sp-quicktest__row">
        <label>
          {t("quickTest.port")}{" "}
          <select
            className="field-input"
            aria-label={t("quickTest.port")}
            value={port}
            onChange={(e) => setPort(Number(e.target.value))}
          >
            {ports.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </label>
        {servedModels.length > 1 ? (
          <label>
            {t("quickTest.model")}{" "}
            <select className="field-input" aria-label={t("quickTest.model")} value={modelId} onChange={(e) => setModelId(e.target.value)}>
              {servedModels.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label>
            {t("quickTest.model")}{" "}
            <input
              type="text"
              className="field-input"
              aria-label={t("quickTest.model")}
              placeholder={servedModels[0] ?? t("quickTest.modelPlaceholder")}
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
            />
          </label>
        )}
        <label>
          {t("quickTest.maxTokens")}{" "}
          <select className="field-input" aria-label={t("quickTest.maxTokens")} value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)}>
            <option value="128">128</option>
            <option value="256">256</option>
            <option value="512">512</option>
            <option value="1024">1024</option>
          </select>
        </label>
      </div>
      {!entry?.available ? <p className="field-hint">{t("quickTest.notServingHint")}</p> : null}
      <label className="sp-quicktest__field">
        <span>{t("quickTest.system")}</span>
        <input
          type="text"
          className="field-input"
          aria-label={t("quickTest.system")}
          placeholder={t("quickTest.systemPlaceholder")}
          value={system}
          onChange={(e) => setSystem(e.target.value)}
        />
      </label>
      <label className="sp-quicktest__field">
        <span>{t("quickTest.prompt")}</span>
        <textarea
          className="field-input sp-quicktest__prompt"
          aria-label={t("quickTest.prompt")}
          rows={3}
          maxLength={4000}
          placeholder={t("quickTest.promptPlaceholder")}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
        />
      </label>
      <div className="sp-quicktest__row">
        <span className="field-hint">{t("quickTest.samples")}</span>
        {samples.map((s) => (
          <button key={s} type="button" className="btn btn--sm btn--ghost" onClick={() => setPrompt(s)}>
            {s.length > 28 ? `${s.slice(0, 28)}…` : s}
          </button>
        ))}
      </div>
      <div className="sp-quicktest__row">
        <button
          type="button"
          className="btn btn--primary btn--sm"
          disabled={running || !prompt.trim() || !spark.online}
          onClick={() => void run()}
        >
          {running ? t("quickTest.running") : t("quickTest.run")}
        </button>
        {result ? (
          <span className="field-hint mono">
            {t("quickTest.meta", {
              ms: result.latencyMs,
              prompt: result.usage?.prompt_tokens ?? "—",
              completion: result.usage?.completion_tokens ?? "—",
            })}
          </span>
        ) : null}
      </div>
      {error ? (
        <p className="field-hint is-warn" role="alert">
          {t("quickTest.failed", { error })}
        </p>
      ) : null}
      {result ? (
        <pre className="sp-quicktest__output" aria-live="polite">
          {result.content || t("quickTest.emptyReply")}
        </pre>
      ) : null}
    </Panel>
  );
}
