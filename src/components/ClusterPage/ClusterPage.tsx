import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PodmanVllmContainer, SparkSnapshot } from "../../api/types";
import {
  cancelClusterBench,
  clearClusterBenchHistory,
  clearHfToken,
  deployClusterRecipe,
  getActiveClusterBench,
  getClusterBench,
  getClusterRecipe,
  getClusterScenarios,
  getHfToken,
  listClusterBenchHistory,
  listClusterRecipes,
  setHfToken,
  startClusterBench,
  type ClusterBenchJob,
  type ClusterBenchHistoryItem,
  type ClusterRecipeDeployResult,
  type ClusterRecipeDetail,
  type ClusterRecipeSummary,
  type HfTokenView,
} from "../../api/clusterClient";
import { cancelShowcase, cancelShowcaseBeacon, getShowcase, listPodmanVllm, startShowcase } from "../../api/client";
import { LiveTerminal } from "../ui/LiveTerminal";
import { LineAreaChart, type LineOverlay, type LinePoint } from "../ui/LineAreaChart";
import { StackedBarChart, type BarBucket } from "../ui/StackedBarChart";
import { NODE_COLORS } from "../EnergyPage/energyStats";
import "../../styles/clusterpage.css";

const PROMPT_TOKEN_OPTIONS = [1024, 4096, 16384, 32768, 65536];
const CONCURRENCY_OPTIONS = [1, 2, 4, 8, 16];

const fmtInt = (v: number | null | undefined) => (v == null ? "—" : Math.round(v).toLocaleString("en-US"));
const fmt1 = (v: number | null | undefined) => (v == null ? "—" : (Math.round(v * 10) / 10).toLocaleString("en-US"));
const fmtBytes = (v: number | null | undefined) => (v == null ? "—" : `${fmt1(v / 1e9)} GB`);
const fmtWh = (v: number | null | undefined) => (v == null ? "—" : v < 1 ? `${v.toFixed(2)} Wh` : `${fmt1(v)} Wh`);
const fmtDuration = (ms: number | null | undefined) => {
  if (ms == null || !Number.isFinite(ms)) return "—";
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
};
const fmtClock = (t: number) =>
  new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(t);
const fmtDay = (t: number) =>
  new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(t);
const promptSizeLabel = (n: number) =>
  n >= 1_000_000 ? `${Math.round((n / 1_000_000) * 10) / 10}M` : n >= 1024 ? `${Math.round(n / 1024)}k` : "";

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const REDACT_KEY = "foxdash.cluster.redactIps";

function readRedactPref(): boolean {
  try {
    return localStorage.getItem(REDACT_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Replace IP addresses in every text node under `root` (tables, samples,
 * chart labels) and return a restore function. Used around window.print()
 * so a saved PDF can be shared without node addresses.
 */
function redactReportIps(root: HTMLElement): () => void {
  const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
  const IPV6 = /\b(?:[0-9a-fA-F]{1,4}:){3,7}[0-9a-fA-F]{1,4}\b/g;
  const changed: { node: Text; original: string }[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "TEXTAREA" || tag === "INPUT") {
        return NodeFilter.FILTER_REJECT;
      }
      const value = node.nodeValue || "";
      return value.match(IPV4) || value.match(IPV6) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  let current: Node | null;
  while ((current = walker.nextNode())) {
    const textNode = current as Text;
    const original = textNode.nodeValue || "";
    const redacted = original.replace(IPV6, "•••").replace(IPV4, "•••");
    if (redacted !== original) {
      changed.push({ node: textNode, original });
      textNode.nodeValue = redacted;
    }
  }
  return () => {
    for (const c of changed) c.node.nodeValue = c.original;
  };
}

/** DeepSeek V4 Flash (or any DeepSeek) container by name, image, model or command. */
function isDeepSeek(c: PodmanVllmContainer): boolean {
  return /deepseek/i.test(`${c.name} ${c.image} ${c.model ?? ""} ${c.servedModelName ?? ""} ${c.servedModel ?? ""} ${c.command}`);
}

export function ClusterPage({ sparks }: { sparks: SparkSnapshot[] }) {
  const { t } = useTranslation("cluster");
  const clusterSparks = useMemo(() => sparks.filter((s) => s.kind !== "nas"), [sparks]);
  const nameOf = useCallback((id: string) => sparks.find((s) => s.id === id)?.name ?? id, [sparks]);

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  // Sparks arrive over the snapshot stream after first paint; preselect the
  // first two online nodes once they show up (once only, so the user can
  // still deselect afterwards).
  const preselectedRef = useRef(false);
  useEffect(() => {
    if (preselectedRef.current || clusterSparks.length === 0) return;
    preselectedRef.current = true;
    const online = clusterSparks.filter((s) => s.online);
    setSelectedIds((online.length >= 2 ? online : clusterSparks).slice(0, 2).map((s) => s.id));
  }, [clusterSparks]);
  const [endpointId, setEndpointId] = useState<string>("");
  const [port, setPort] = useState<number>(0);
  const [modelId, setModelId] = useState("");
  const [promptTokens, setPromptTokens] = useState(16384);
  const [maxTokens, setMaxTokens] = useState(512);
  const [concurrencies, setConcurrencies] = useState<number[]>([1, 2, 4, 8]);
  const [fabric, setFabric] = useState(true);
  const [temperature, setTemperature] = useState(0.7);
  const [catalog, setCatalog] = useState<{ id: string; kind: string; promptTokens: number; maxTokens: number }[]>([]);
  const [presets, setPresets] = useState<Record<string, string[]>>({});
  const [preset, setPreset] = useState("standard");
  const [suite, setSuite] = useState<string[]>([]);

  const [sourceMode, setSourceMode] = useState<"node" | "container">("node");
  const [containers, setContainers] = useState<PodmanVllmContainer[]>([]);
  const [containersFor, setContainersFor] = useState("");
  const [containersError, setContainersError] = useState<string | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [containerName, setContainerName] = useState("");
  const [autoDetected, setAutoDetected] = useState<{
    sparkId: string;
    container: PodmanVllmContainer;
    containers: PodmanVllmContainer[];
  } | null>(null);
  const endpointTouchedRef = useRef(false);
  const autoDetectRanRef = useRef(false);

  const [job, setJob] = useState<ClusterBenchJob | null>(null);
  const [report, setReport] = useState<ClusterBenchJob | null>(null);
  const [history, setHistory] = useState<ClusterBenchHistoryItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [activeBenchId, setActiveBenchId] = useState<string | null>(null);

  // Keep the endpoint inside the selection and the port valid for it.
  useEffect(() => {
    if (selectedIds.length === 0) return;
    if (!selectedIds.includes(endpointId)) {
      const spark = clusterSparks.find((s) => s.id === selectedIds[0]);
      setEndpointId(selectedIds[0]);
      const ports = spark?.llmPorts?.length ? spark.llmPorts : [8888, 8000, 11434];
      const llmList = Array.isArray(spark?.metrics?.llm) ? spark.metrics.llm : [];
      const liveIdx = llmList.findIndex((m) => m?.available);
      setPort(liveIdx >= 0 && ports[liveIdx] ? ports[liveIdx] : ports[0] ?? 11434);
      setModelId("");
    }
  }, [selectedIds, endpointId, clusterSparks]);

  const endpointSpark = clusterSparks.find((s) => s.id === endpointId) ?? null;
  const endpointPorts = useMemo(() => {
    const ports = endpointSpark?.llmPorts?.length ? endpointSpark.llmPorts : [8888, 8000, 11434];
    return [...new Set(ports)];
  }, [endpointSpark]);
  const detectedModel = useMemo(() => {
    const llm = endpointSpark?.metrics?.llm;
    if (!Array.isArray(llm) || !llm.length) return null;
    const idx = endpointPorts.indexOf(port);
    const entry = (idx >= 0 ? llm[idx] : null) || llm.find((m) => m?.available) || llm[0];
    return entry?.modelId ?? null;
  }, [endpointSpark, endpointPorts, port]);

  const selectedContainer = containers.find((c) => c.name === containerName) ?? null;

  const selectContainer = useCallback((c: PodmanVllmContainer) => {
    setContainerName(c.name);
    if (c.hostPort) setPort(c.hostPort);
    setModelId(c.servedModel || c.model || "");
  }, []);

  const detectContainers = useCallback(
    async (sparkId: string) => {
      if (!sparkId) return;
      setDetecting(true);
      setContainersError(null);
      try {
        const res = await listPodmanVllm(sparkId, true);
        setContainersFor(sparkId);
        setContainersError(res.available ? null : res.error);
        const sorted = [...res.containers].sort(
          (a, b) => Number(isDeepSeek(b)) - Number(isDeepSeek(a)) || Number(b.running) - Number(a.running)
        );
        setContainers(sorted);
        const pick = sorted.find((c) => isDeepSeek(c) && c.running) || sorted.find((c) => c.running);
        if (pick) selectContainer(pick);
        else setContainerName("");
      } catch (err) {
        setContainersFor(sparkId);
        setContainers([]);
        setContainersError(errMsg(err));
      } finally {
        setDetecting(false);
      }
    },
    [selectContainer]
  );

  // Detect once per endpoint node when entering container mode.
  useEffect(() => {
    if (sourceMode === "container" && endpointId && containersFor !== endpointId && !detecting) {
      void detectContainers(endpointId);
    }
  }, [sourceMode, endpointId, containersFor, detecting, detectContainers]);

  const applyDetected = useCallback(
    (sparkId: string, list: PodmanVllmContainer[], c: PodmanVllmContainer) => {
      setSelectedIds((cur) => (cur.includes(sparkId) ? cur : [...cur, sparkId]));
      setEndpointId(sparkId);
      setSourceMode("container");
      setContainers(
        [...list].sort((a, b) => Number(isDeepSeek(b)) - Number(isDeepSeek(a)) || Number(b.running) - Number(a.running))
      );
      setContainersFor(sparkId);
      selectContainer(c);
    },
    [selectContainer]
  );

  // On load, look for a running DeepSeek container on any online node; when
  // found, offer it (and pre-select it unless the user already picked settings).
  useEffect(() => {
    if (autoDetectRanRef.current || clusterSparks.length === 0) return;
    autoDetectRanRef.current = true;
    void (async () => {
      for (const spark of clusterSparks.filter((s) => s.online)) {
        try {
          const res = await listPodmanVllm(spark.id, true);
          const hit = res.containers.find((c) => c.running && isDeepSeek(c));
          if (hit) {
            setAutoDetected({ sparkId: spark.id, container: hit, containers: res.containers });
            if (!endpointTouchedRef.current) applyDetected(spark.id, res.containers, hit);
            return;
          }
        } catch {
          /* try the next node */
        }
      }
    })();
  }, [clusterSparks, applyDetected]);

  const refreshHistory = useCallback(async () => {
    try {
      const { runs } = await listClusterBenchHistory();
      setHistory(runs);
      return runs;
    } catch {
      return [];
    }
  }, []);

  const loadReport = useCallback(async (benchId: string) => {
    try {
      const rec = await getClusterBench(benchId);
      setReport(rec);
      return rec;
    } catch (err) {
      setError(errMsg(err));
      return null;
    }
  }, []);

  // Initial load: resume watching a running job, else show the latest report.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { job: active } = await getActiveClusterBench();
        if (cancelled) return;
        if (active) {
          setJob(active);
          setActiveBenchId(active.benchId);
        }
        const runs = await refreshHistory();
        if (!cancelled && !active && runs[0]) await loadReport(runs[0].benchId);
      } catch {
        /* offline server: page still renders controls */
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Scenario catalog + presets for the suite picker (server-owned list).
  useEffect(() => {
    let cancelled = false;
    getClusterScenarios()
      .then((res) => {
        if (cancelled) return;
        setCatalog(res.scenarios);
        setPresets(res.presets);
        setSuite((cur) => (cur.length ? cur : res.presets.standard ?? res.scenarios.map((s) => s.id)));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Poll the active run once a second; on completion fetch the final record.
  useEffect(() => {
    if (!activeBenchId) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const { job: aj } = await getActiveClusterBench();
        if (cancelled) return;
        if (aj && aj.benchId === activeBenchId) {
          setJob(aj);
          return;
        }
        const final = await getClusterBench(activeBenchId).catch(() => null);
        if (cancelled) return;
        if (final) {
          setJob(final);
          setReport(final);
        }
        setActiveBenchId(null);
        void refreshHistory();
      } catch {
        /* keep polling through transient failures */
      }
    };
    void tick();
    const timer = window.setInterval(tick, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeBenchId, refreshHistory]);

  const running = activeBenchId != null;
  const canRun =
    !running &&
    selectedIds.length >= 2 &&
    endpointId &&
    selectedIds.includes(endpointId) &&
    (sourceMode === "node" || Boolean(selectedContainer?.running));

  const start = async () => {
    setError(null);
    try {
      const started = await startClusterBench({
        nodeIds: selectedIds,
        endpointSparkId: endpointId,
        port: sourceMode === "container" && selectedContainer?.hostPort ? selectedContainer.hostPort : port || undefined,
        modelId:
          modelId.trim() ||
          (sourceMode === "container" ? selectedContainer?.servedModel || selectedContainer?.model || null : null),
        ...(sourceMode === "container" && selectedContainer
          ? {
              podmanContainer: selectedContainer.name,
              container: {
                name: selectedContainer.name,
                image: selectedContainer.image,
                runtime: selectedContainer.runtime,
                id: selectedContainer.id,
              },
            }
          : {}),
        promptTokens,
        maxTokens,
        concurrencies,
        suite,
        preset,
        temperature,
        fabric,
      });
      setJob(started);
      setActiveBenchId(started.benchId);
    } catch (err) {
      setError(errMsg(err));
    }
  };

  const cancel = async () => {
    if (!job) return;
    try {
      await cancelClusterBench(job.benchId);
    } catch (err) {
      setError(errMsg(err));
    }
  };

  const clearHistory = async () => {
    setError(null);
    try {
      await clearClusterBenchHistory();
      setHistory([]);
      setReport(null);
    } catch (err) {
      setError(errMsg(err));
    }
  };

  const toggleNode = (id: string) => {
    setSelectedIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  };

  const toggleConcurrency = (c: number) => {
    setConcurrencies((cur) =>
      cur.includes(c) ? cur.filter((x) => x !== c) : [...cur, c].sort((a, b) => a - b)
    );
  };

  return (
    <div className="cl-page">
      <header className="page-head">
        <div>
          <h1>{t("title")}</h1>
          <p className="page-head__sub">{t("subtitle")}</p>
        </div>
      </header>

      {error ? (
        <div className="cl-error" role="alert">
          {error}
        </div>
      ) : null}

      <section className="panel cl-controls" aria-label={t("run")}>
        {autoDetected && !(sourceMode === "container" && containerName === autoDetected.container.name) ? (
          <div className="cl-detected" role="status">
            <span className="cl-badge cl-badge--deepseek">{t("deepseekBadge")}</span>
            <span className="mono">{autoDetected.container.name}</span>
            <span className="cl-muted">
              {nameOf(autoDetected.sparkId)} · {autoDetected.container.servedModel || autoDetected.container.model || ""}
            </span>
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={() => {
                endpointTouchedRef.current = true;
                applyDetected(autoDetected.sparkId, autoDetected.containers, autoDetected.container);
              }}
            >
              {t("useDetected")}
            </button>
          </div>
        ) : null}
        <div className="cl-field cl-field--wide">
          <span className="eyebrow">{t("nodes")}</span>
          <div className="cl-chips" role="group" aria-label={t("nodes")}>
            {clusterSparks.map((s) => {
              const on = selectedIds.includes(s.id);
              return (
                <button
                  key={s.id}
                  type="button"
                  className={`cl-chip${on ? " is-on" : ""}`}
                  aria-pressed={on}
                  disabled={!s.online || running}
                  title={s.online ? undefined : s.name}
                  onClick={() => toggleNode(s.id)}
                >
                  <i className={`sdot ${s.online ? "" : "sdot--warn"}`} aria-hidden />
                  {s.name}
                </button>
              );
            })}
          </div>
        </div>

        <div className="cl-field">
          <span className="eyebrow">{t("endpointSource")}</span>
          <div className="seg" role="group" aria-label={t("endpointSource")}>
            <button type="button" aria-pressed={sourceMode === "node"} className={sourceMode === "node" ? "is-on" : ""} disabled={running} onClick={() => { endpointTouchedRef.current = true; setSourceMode("node"); }}>
              {t("sourceNode")}
            </button>
            <button type="button" aria-pressed={sourceMode === "container"} className={sourceMode === "container" ? "is-on" : ""} disabled={running} onClick={() => { endpointTouchedRef.current = true; setSourceMode("container"); }}>
              {t("sourceContainer")}
            </button>
          </div>
        </div>

        <label className="cl-field">
          <span className="eyebrow">{t("endpoint")}</span>
          <select value={endpointId} disabled={running} onChange={(e) => { endpointTouchedRef.current = true; setEndpointId(e.target.value); setModelId(""); }} aria-label={t("endpoint")}>
            {selectedIds.map((id) => (
              <option key={id} value={id}>
                {nameOf(id)}
              </option>
            ))}
          </select>
        </label>

        {sourceMode === "node" ? (
          <>
            <label className="cl-field">
              <span className="eyebrow">{t("port")}</span>
              <select value={port} disabled={running} onChange={(e) => setPort(Number(e.target.value))} aria-label={t("port")}>
                {endpointPorts.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>

            <label className="cl-field">
              <span className="eyebrow">{t("model")}</span>
              <input
                type="text"
                value={modelId}
                disabled={running}
                placeholder={detectedModel ?? t("modelPlaceholder")}
                onChange={(e) => setModelId(e.target.value)}
                aria-label={t("model")}
              />
            </label>
          </>
        ) : (
          <div className="cl-field cl-field--wide">
            <span className="eyebrow">{t("sourceContainer")}</span>
            <div className="cl-containers">
              <div className="cl-containers__head">
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={detecting || running || !endpointId}
                  onClick={() => void detectContainers(endpointId)}
                >
                  {detecting ? t("detecting") : t("detectContainers")}
                </button>
                {containersError ? (
                  <span className="cl-hint" role="alert">
                    {containersError}
                  </span>
                ) : null}
              </div>
              {containersFor === endpointId && containers.length === 0 && !detecting ? (
                <p className="cl-hint">{t("noContainers")}</p>
              ) : null}
              <div className="cl-container-list" role="radiogroup" aria-label={t("sourceContainer")}>
                {containers.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    role="radio"
                    aria-checked={containerName === c.name}
                    className={`cl-container-row${containerName === c.name ? " is-on" : ""}`}
                    disabled={running || !c.running}
                    onClick={() => { endpointTouchedRef.current = true; selectContainer(c); }}
                  >
                    <span className="cl-container-row__name">{c.name}</span>
                    <span className="cl-badge">{c.runtime}</span>
                    <span className="cl-badge">{c.kind}</span>
                    {isDeepSeek(c) ? <span className="cl-badge cl-badge--deepseek">{t("deepseekBadge")}</span> : null}
                    <span className="cl-muted mono">{c.servedModel || c.model || ""}</span>
                    <span className="cl-muted">{c.running ? t("recipeRunning") : t("recipeStopped")}</span>
                  </button>
                ))}
              </div>
              {selectedContainer ? (
                <div className="cl-recipe">
                  <div className="cl-recipe__title">{t("recipeTitle")}</div>
                  <dl className="cl-recipe__grid">
                    <div>
                      <dt>{t("recipeImage")}</dt>
                      <dd className="mono">{selectedContainer.image}</dd>
                    </div>
                    <div>
                      <dt>{t("model")}</dt>
                      <dd className="mono">{selectedContainer.servedModel || selectedContainer.model || "—"}</dd>
                    </div>
                    <div>
                      <dt>{t("recipePorts")}</dt>
                      <dd className="mono">
                        {selectedContainer.hostPort ?? "—"} → {selectedContainer.containerPort ?? "—"}
                      </dd>
                    </div>
                    <div>
                      <dt>{t("recipeContext")}</dt>
                      <dd className="mono">{selectedContainer.contextLength != null ? fmtInt(selectedContainer.contextLength) : "—"}</dd>
                    </div>
                  </dl>
                  {selectedContainer.command ? <pre className="cl-recipe__cmd">{selectedContainer.command}</pre> : null}
                </div>
              ) : containers.length > 0 ? (
                <p className="cl-hint">{t("selectContainer")}</p>
              ) : null}
            </div>
          </div>
        )}

        <label className="cl-field">
          <span className="eyebrow">{t("promptTokens")}</span>
          <select value={promptTokens} disabled={running} onChange={(e) => setPromptTokens(Number(e.target.value))} aria-label={t("promptTokens")}>
            {PROMPT_TOKEN_OPTIONS.map((n) => (
              <option key={n} value={n}>
                {n >= 1024 ? `${n / 1024}k` : n}
              </option>
            ))}
          </select>
        </label>

        <label className="cl-field">
          <span className="eyebrow">{t("maxTokens")}</span>
          <input type="number" min={64} max={2048} step={32} value={maxTokens} disabled={running} onChange={(e) => setMaxTokens(Number(e.target.value))} aria-label={t("maxTokens")} />
        </label>

        <label className="cl-field">
          <span className="eyebrow">{t("temperature")}</span>
          <input type="number" min={0} max={2} step={0.1} value={temperature} disabled={running} onChange={(e) => setTemperature(Number(e.target.value))} aria-label={t("temperature")} />
        </label>

        <div className="cl-field cl-field--wide">
          <span className="eyebrow">{t("concurrencies")}</span>
          <div className="cl-chips" role="group" aria-label={t("concurrencies")}>
            {CONCURRENCY_OPTIONS.map((c) => (
              <button
                key={c}
                type="button"
                className={`cl-chip${concurrencies.includes(c) ? " is-on" : ""}`}
                aria-pressed={concurrencies.includes(c)}
                disabled={running}
                onClick={() => toggleConcurrency(c)}
              >
                ×{c}
              </button>
            ))}
          </div>
        </div>

        <div className="cl-field cl-field--wide">
          <span className="eyebrow">{t("suiteLabel")}</span>
          <div className="cl-suite-row">
            <select
              value={preset}
              disabled={running}
              aria-label={t("suiteLabel")}
              onChange={(e) => {
                const next = e.target.value;
                setPreset(next);
                if (next !== "custom" && presets[next]) setSuite(presets[next]);
              }}
            >
              <option value="quick">{t("presetQuick")}</option>
              <option value="standard">{t("presetStandard")}</option>
              <option value="full">{t("presetFull")}</option>
              <option value="custom">{t("presetCustom")}</option>
            </select>
            <div className="cl-chips" role="group" aria-label={t("suiteLabel")}>
              {catalog.map((s) => {
                const on = suite.includes(s.id);
                return (
                  <button
                    key={s.id}
                    type="button"
                    className={`cl-chip${on ? " is-on" : ""}`}
                    aria-pressed={on}
                    disabled={running}
                    title={s.kind}
                    onClick={() => {
                      setPreset("custom");
                      setSuite((cur) => (on ? cur.filter((x) => x !== s.id) : [...cur, s.id]));
                    }}
                  >
                    {s.id}
                    {s.promptTokens >= 1024 ? ` ${promptSizeLabel(s.promptTokens)}` : ""}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <label className="cl-check">
          <input type="checkbox" checked={fabric} disabled={running} onChange={(e) => setFabric(e.target.checked)} />
          <span>{t("fabric")}</span>
        </label>

        <div className="cl-actions">
          {!running ? (
            <button type="button" className="btn btn--primary btn--sm" disabled={!canRun} onClick={() => void start()}>
              {t("run")}
            </button>
          ) : (
            <button type="button" className="btn btn--danger btn--sm" onClick={() => void cancel()}>
              {t("cancel")}
            </button>
          )}
          {selectedIds.length < 2 ? <span className="cl-hint">{t("needTwoNodes")}</span> : null}
          <span className="cl-hint">{t("endpointHint")}</span>
        </div>
      </section>

      {job && running ? (
        <section className="panel cl-live" aria-live="polite">
          <div className="cl-live__head">
            <span className="cl-badge cl-badge--run">{t("runningBadge")}</span>
            <span className="cl-live__phase">
              {job.progress.message}
            </span>
            <span className="cl-live__elapsed mono">{t("elapsed")} {fmtDuration(job.progress.elapsedMs)}</span>
          </div>
          <div className="cl-live__stats">
            <span>
              <i>{t("liveFleetW")}</i>
              <b className="mono">{job.progress.live?.fleetWatts != null ? `${Math.round(job.progress.live.fleetWatts)} W` : "—"}</b>
            </span>
            <span>
              <i>{t("liveFabric")}</i>
              <b className="mono">{job.progress.live?.fabricBps != null ? `${fmt1(job.progress.live.fabricBps / 1e9)} GB/s` : "—"}</b>
            </span>
            <span>
              <i>{t("liveMem")}</i>
              <b className="mono">{job.progress.live?.memUsedTotal != null ? fmtBytes(job.progress.live.memUsedTotal) : "—"}</b>
            </span>
          </div>
        </section>
      ) : null}

      <RecipesPanel sparks={clusterSparks} defaultNodeId={endpointId} />

      <LiveShowcasePanel
        endpointId={endpointId}
        endpointName={endpointSpark?.name ?? "—"}
        port={port}
        modelId={modelId.trim() || detectedModel}
        maxTokens={maxTokens}
        temperature={temperature}
        disabled={!endpointId}
      />

      {report?.results ? <ReportView job={report} nameOf={nameOf} /> : null}
      {report && !report.results ? (
        <section className="panel cl-state" role="status">
          <h2>{report.status === "failed" ? t("failed") : report.status === "cancelled" ? t("cancelled") : t("completed")}</h2>
          {report.error ? <p>{report.error}</p> : null}
        </section>
      ) : null}

      <section className="panel cl-history">
        <div className="cl-history__head">
          <h2>{t("historyTitle")}</h2>
          {history.length > 0 ? (
            <button type="button" className="btn btn--ghost btn--sm" disabled={running} onClick={() => void clearHistory()}>
              {t("clearHistory")}
            </button>
          ) : null}
        </div>
        {history.length === 0 ? (
          <p className="cl-hint">{t("noRuns")}</p>
        ) : (
          <ul className="cl-history__list">
            {history.map((h) => (
              <li key={h.benchId}>
                <button
                  type="button"
                  className={`cl-history__row${report?.benchId === h.benchId ? " is-on" : ""}`}
                  onClick={() => void loadReport(h.benchId)}
                >
                  <span className="cl-history__when">{h.createdAt ? fmtDay(h.createdAt) : "—"}</span>
                  <span className="cl-history__meta">
                    {h.config?.modelId || "—"} · {(h.config?.nodeIds ?? []).length} nodes · {h.config?.endpointSparkId ? nameOf(h.config.endpointSparkId) : ""}
                  </span>
                  <span className="cl-history__nums mono">
                    {h.headline
                      ? `${fmtInt(h.headline.prefillTps)} tok/s prefill · ${fmtInt(h.headline.peakDecodeTps)} tok/s decode · ${fmtWh(h.headline.energyWh)}`
                      : h.error || h.status}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function ReportView({ job, nameOf }: { job: ClusterBenchJob; nameOf: (id: string) => string }) {
  const { t } = useTranslation("cluster");
  const reportRef = useRef<HTMLElement | null>(null);
  const [redactIps, setRedactIps] = useState<boolean>(() => readRedactPref());
  const redactRef = useRef(redactIps);
  redactRef.current = redactIps;

  // Redact IPs in the printed report only; the on-screen report is untouched.
  useEffect(() => {
    let restore: (() => void) | null = null;
    const before = () => {
      if (redactRef.current && reportRef.current && !restore) restore = redactReportIps(reportRef.current);
    };
    const after = () => {
      restore?.();
      restore = null;
    };
    window.addEventListener("beforeprint", before);
    window.addEventListener("afterprint", after);
    return () => {
      window.removeEventListener("beforeprint", before);
      window.removeEventListener("afterprint", after);
      after();
    };
  }, []);

  const r = job.results;
  if (!r) return null;
  const cfg = job.config;
  const colorOf = (id: string) => NODE_COLORS[Math.max(0, r.nodeIds.indexOf(id)) % NODE_COLORS.length] ?? "var(--color-accent)";

  const waveBuckets: BarBucket[] = r.waves.map((w) => ({
    key: `x${w.concurrency}`,
    label: `×${w.concurrency}`,
    title: `Concurrency ×${w.concurrency}`,
    values: { agg: w.aggregateDecodeTps },
  }));
  const waveByKey = new Map(r.waves.map((w) => [`x${w.concurrency}`, w]));

  const series = r.series ?? [];
  const toPoints = (pick: (p: (typeof series)[number]) => number | null): LinePoint[] =>
    series.map((p) => ({ key: String(p.t), label: fmtClock(p.t), title: fmtClock(p.t), value: pick(p) }));
  const nodeOverlay = (pick: (n: { watts: number | null; memUsed: number | null }) => number | null): LineOverlay[] =>
    r.nodeIds.map((id) => ({
      id,
      label: nameOf(id),
      color: colorOf(id),
      values: series.map((p) => pick(p.nodes[id] ?? { watts: null, memUsed: null })),
    }));

  const kpis = [
    { k: t("kpiPrefill"), v: r.prefill ? `${fmtInt(r.prefill.prefillTps)} tok/s` : "—" },
    { k: t("kpiTtft"), v: r.prefill ? `${fmtInt(r.prefill.ttftMs)} ms` : "—" },
    { k: t("kpiPeakDecode"), v: `${fmtInt(r.peakDecodeTps)} tok/s` },
    { k: t("kpiTokens"), v: fmtInt(r.totalCompletionTokens) },
    { k: t("kpiEnergy"), v: r.energy ? fmtWh(r.energy.totalWh) : "—" },
    { k: t("kpiWhPer1k"), v: r.energy?.whPer1kTokens != null ? `${fmt1(r.energy.whPer1kTokens)} Wh` : "—" },
    { k: t("kpiCost"), v: r.costs?.totalEur != null ? `${r.costs.currency}${r.costs.totalEur.toFixed(4)}` : "—" },
    { k: t("kpiDuration"), v: fmtDuration(r.durationMs) },
  ];

  return (
    <section className="panel cl-report" ref={reportRef}>
      <div className="cl-report__head">
        <h2>{t("reportTitle")}</h2>
        <span className="cl-hint">
          {r.modelId || "—"} · {r.endpointName} · {r.nodeIds.map(nameOf).join(", ")}
          {cfg.container?.name ? (
            <>
              {" "}
              · container <span className="mono">{cfg.container.name}</span>
              {cfg.container.image ? <span className="mono"> ({cfg.container.image})</span> : null}
            </>
          ) : null}
        </span>
        <label className="cl-check">
          <input
            type="checkbox"
            checked={redactIps}
            onChange={(e) => {
              setRedactIps(e.target.checked);
              try {
                localStorage.setItem(REDACT_KEY, e.target.checked ? "1" : "0");
              } catch {
                /* preference is a convenience */
              }
            }}
          />
          <span>{t("redactIps")}</span>
        </label>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={() => {
            const prevTitle = document.title;
            document.title = `spark-cluster-report-${new Date().toISOString().slice(0, 10)}`;
            const restore = () => {
              document.title = prevTitle;
              window.removeEventListener("afterprint", restore);
            };
            window.addEventListener("afterprint", restore);
            window.setTimeout(restore, 60_000);
            window.print();
          }}
        >
          {t("printPdf")}
        </button>
      </div>

      <dl className="cl-kpis">
        {kpis.map((k) => (
          <div key={k.k} className="cl-kpi">
            <dt>{k.k}</dt>
            <dd className="mono">{k.v}</dd>
          </div>
        ))}
      </dl>

      <h3>{t("fabricTitle")}</h3>
      {cfg.fabric && r.fabric.length > 0 ? (
        <div className="cl-tablewrap">
          <table className="cl-table">
            <thead>
              <tr>
                <th>{t("fabricFrom")}</th>
                <th>{t("fabricTo")}</th>
                <th>{t("fabricAchieved")}</th>
                <th>{t("fabricLink")}</th>
                <th>{t("fabricStatus")}</th>
              </tr>
            </thead>
            <tbody>
              {r.fabric.map((f, i) => (
                <tr key={i}>
                  <td>
                    {nameOf(f.from)}
                    {f.fromIp ? <span className="cl-muted mono"> {f.fromIp}</span> : null}
                  </td>
                  <td>
                    {nameOf(f.to)}
                    {f.toIp ? <span className="cl-muted mono"> {f.toIp}</span> : null}
                  </td>
                  <td className="mono">{f.gbps != null ? `${fmt1(f.gbps)} Gbps` : "—"}</td>
                  <td className="mono">{f.linkRateGbps != null ? `${fmtInt(f.linkRateGbps)} Gbps` : "—"}</td>
                  <td>{f.error ? f.error : f.method}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="cl-hint">{t("fabricEmpty")}</p>
      )}

      {r.waves.length > 0 ? (
        <>
          <h3>{t("wavesTitle")}</h3>
          <StackedBarChart
            buckets={waveBuckets}
            series={[{ id: "agg", label: t("kpiPeakDecode"), color: "var(--color-accent)" }]}
            height={200}
            format={(v) => fmtInt(v)}
            unit="tok/s"
            ariaLabel={t("wavesTitle")}
            footer={(b) => {
              const w = waveByKey.get(b.key);
              return w ? `${t("wavesMean")}: ${fmtInt(w.meanDecodeTps)} tok/s · TTFT ${fmtInt(w.meanTtftMs)} ms` : "";
            }}
          />
        </>
      ) : null}

      {r.scenarios?.length ? (
        <>
          <h3>{t("scenariosTitle")}</h3>
          <div className="cl-tablewrap">
            <table className="cl-table">
              <thead>
                <tr>
                  <th>{t("scenariosTitle")}</th>
                  <th>{t("scContext")}</th>
                  <th>{t("scOutput")}</th>
                  <th>TTFT</th>
                  <th>tok/s</th>
                  <th>{t("energyWh")}</th>
                  <th>{t("scCost")}</th>
                </tr>
              </thead>
              <tbody>
                {r.scenarios.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <span className="mono">{s.id}</span> <span className="cl-badge">{s.kind}</span>
                      {s.error ? <div className="cl-muted">{s.error}</div> : null}
                    </td>
                    <td className="mono">{fmtInt(s.contextTokens)}</td>
                    <td className="mono">{fmtInt(s.completionTokens)}</td>
                    <td className="mono">{fmtInt(s.ttftMs)} ms</td>
                    <td className="mono">{fmtInt(s.decodeTps)}</td>
                    <td className="mono">{fmtWh(s.energyWh)}</td>
                    <td className="mono">{s.costEur != null ? `${r.costs?.currency ?? ""}${s.costEur.toFixed(4)}` : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}

      {series.length >= 2 ? (
        <>
          <h3>{t("seriesPower")}</h3>
          <LineAreaChart
            points={toPoints((p) => p.watts)}
            overlays={nodeOverlay((n) => n.watts)}
            height={180}
            format={(v) => `${Math.round(v)}`}
            unit="W"
            color="var(--color-info)"
            ariaLabel={t("seriesPower")}
          />
          <h3>{t("seriesFabric")}</h3>
          <LineAreaChart
            points={toPoints((p) => (p.fabricBps == null ? null : p.fabricBps / 1e9))}
            height={160}
            format={(v) => fmt1(v)}
            unit="GB/s"
            color="var(--color-success)"
            ariaLabel={t("seriesFabric")}
          />
          <h3>{t("seriesMem")}</h3>
          <LineAreaChart
            points={toPoints((p) => (p.memUsed == null ? null : p.memUsed / 1e9))}
            overlays={nodeOverlay((n) => (n.memUsed == null ? null : n.memUsed / 1e9))}
            height={160}
            format={(v) => fmt1(v)}
            unit="GB"
            color="var(--color-violet)"
            ariaLabel={t("seriesMem")}
          />
        </>
      ) : null}

      {r.energy ? (
        <>
          <h3>{t("energyTitle")}</h3>
          <div className="cl-tablewrap">
            <table className="cl-table">
              <thead>
                <tr>
                  <th>{t("energyNode")}</th>
                  <th>{t("energyWh")}</th>
                  <th>{t("energySampled")}</th>
                  <th>{t("energyPeakMem")}</th>
                </tr>
              </thead>
              <tbody>
                {r.nodeIds.map((id) => {
                  const e = r.energy!.byNode[id];
                  return (
                    <tr key={id}>
                      <td>{nameOf(id)}</td>
                      <td className="mono">{e ? fmtWh(e.wh) : "—"}</td>
                      <td className="mono">{e ? fmtDuration(e.coveredMs) : "—"}</td>
                      <td className="mono">
                        {e?.peakMemBytes != null ? `${fmt1(e.peakMemBytes / 1e9)} GB` : "—"}
                        {e?.memTotalBytes ? <span className="cl-muted"> / {fmt1(e.memTotalBytes / 1e9)} GB</span> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      ) : null}

      {r.samples.length > 0 ? (
        <>
          <h3>{t("samplesTitle")}</h3>
          <div className="cl-samples">
            {r.samples.map((s, i) => (
              <article key={i} className="cl-sample">
                <div className="cl-sample__head">
                  <span className="cl-badge">{s.kind}</span>
                  <span className="cl-muted mono">
                    {fmtInt(s.promptTokens)} prompt tok · {fmtInt(s.completionTokens)} out · TTFT {fmtInt(s.ttftMs)} ms
                    {s.decodeTps > 0 ? ` · ${fmtInt(s.decodeTps)} tok/s` : ""}
                  </span>
                </div>
                <div className="cl-sample__label">{t("samplePrompt")}</div>
                <pre className="cl-sample__text">{s.prompt ?? (s.promptHead ? `${s.promptHead}…` : "")}</pre>
                {s.error ? (
                  <div className="cl-error" role="alert">
                    {s.error}
                  </div>
                ) : (
                  <>
                    <div className="cl-sample__label">{t("sampleOutput")}</div>
                    <pre className="cl-sample__text">{s.output || "—"}</pre>
                  </>
                )}
              </article>
            ))}
          </div>
        </>
      ) : null}
    </section>
  );
}

function LiveShowcasePanel({
  endpointId,
  endpointName,
  port,
  modelId,
  maxTokens,
  temperature,
  disabled,
}: {
  endpointId: string;
  endpointName: string;
  port: number;
  modelId: string | null;
  maxTokens: number;
  temperature: number;
  disabled: boolean;
}) {
  const { t } = useTranslation("cluster");
  const [prompt, setPrompt] = useState("");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  const [sparkId, setSparkId] = useState("");
  const [running, setRunning] = useState(false);
  const [lines, setLines] = useState<readonly { seq: number; text: string }[]>([]);
  const [partial, setPartial] = useState("");
  const [meta, setMeta] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const beaconRef = useRef<{ sparkId: string; sessionId: string } | null>(null);

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    let timer = 0;
    const tick = async () => {
      try {
        const state = await getShowcase(sparkId, sessionId);
        if (cancelled) return;
        const stream = state.streams?.[0];
        const content = stream?.content ?? "";
        const parts = content.split("\n");
        setLines(parts.slice(0, -1).map((text, i) => ({ seq: i, text })));
        setPartial(parts[parts.length - 1] ?? "");
        setMeta(
          stream
            ? `${stream.tokenCount} tok${stream.decodeTps > 0 ? ` · ${fmtInt(stream.decodeTps)} tok/s` : ""}${stream.error ? ` · ${stream.error}` : ""}`
            : null
        );
        if (state.status !== "running") {
          setRunning(false);
          beaconRef.current = null;
          return;
        }
      } catch {
        /* transient poll failure: keep trying */
      }
      if (!cancelled) timer = window.setTimeout(tick, 1000);
    };
    void tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [sessionId, sparkId]);

  // Best-effort cancel if the page goes away mid-stream (same pattern as Showcase).
  useEffect(
    () => () => {
      const live = beaconRef.current;
      if (live) cancelShowcaseBeacon(live.sparkId, live.sessionId);
    },
    []
  );

  const start = async () => {
    setError(null);
    setLines([]);
    setPartial("");
    setMeta(null);
    try {
      const res = await startShowcase(endpointId, {
        port,
        modelId: modelId || null,
        maxTokens,
        temperature,
        prompts: [prompt.trim() || "Explain tensor parallelism across two DGX Sparks in two short paragraphs."],
      });
      setSparkId(endpointId);
      setStarted(true);
      setSessionId(res.sessionId);
      beaconRef.current = { sparkId: endpointId, sessionId: res.sessionId };
      setRunning(true);
    } catch (err) {
      setError(errMsg(err));
    }
  };

  const stop = async () => {
    if (!sessionId) return;
    beaconRef.current = null;
    setRunning(false);
    try {
      await cancelShowcase(sparkId, sessionId);
    } catch {
      /* already finished */
    }
  };

  return (
    <section className="panel cl-live-view">
      <div className="cl-live-view__head">
        <h2>
          {t("liveTitle")} <span className="cl-muted">· {endpointName}</span>
        </h2>
        {meta ? <span className="cl-muted mono">{meta}</span> : null}
      </div>
      {error ? (
        <div className="cl-error" role="alert">
          {error}
        </div>
      ) : null}
      <div className="cl-live-view__controls">
        <label className="cl-field cl-field--grow">
          <span className="eyebrow">{t("livePrompt")}</span>
          <input type="text" value={prompt} disabled={disabled || running} onChange={(e) => setPrompt(e.target.value)} aria-label={t("livePrompt")} />
        </label>
        {!running ? (
          <button type="button" className="btn btn--primary btn--sm" disabled={disabled} onClick={() => void start()}>
            {t("liveStart")}
          </button>
        ) : (
          <button type="button" className="btn btn--danger btn--sm" onClick={() => void stop()}>
            {t("liveStop")}
          </button>
        )}
      </div>
      {started ? (
        <LiveTerminal lines={lines} partial={partial} running={running} emptyText={t("liveIdle")} />
      ) : (
        <p className="cl-hint">{t("liveIdle")}</p>
      )}
    </section>
  );
}

/** MiaAI-Lab recipe browser: list, inspect, deploy compose recipes; HF token. */
function RecipesPanel({ sparks, defaultNodeId }: { sparks: SparkSnapshot[]; defaultNodeId: string }) {
  const { t } = useTranslation("cluster");
  const [recipes, setRecipes] = useState<ClusterRecipeSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [recipesOnly, setRecipesOnly] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<ClusterRecipeDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [hf, setHf] = useState<HfTokenView>({ configured: false, hint: null });
  const [hfInput, setHfInput] = useState("");
  const [deployNodeId, setDeployNodeId] = useState("");
  const [deployCompose, setDeployCompose] = useState("");
  const [deploying, setDeploying] = useState(false);
  const [deployArmed, setDeployArmed] = useState(false);
  const [deployResult, setDeployResult] = useState<ClusterRecipeDeployResult | null>(null);
  const [deployError, setDeployError] = useState<string | null>(null);
  const [githubError, setGithubError] = useState<string | null>(null);
  const [envExtra, setEnvExtra] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listClusterRecipes();
      setRecipes(res.recipes);
      setGithubError(res.githubError ?? null);
      setSelected((cur) => cur ?? res.recipes.find((r) => r.isDeepSeek && r.isRecipe)?.name ?? res.recipes[0]?.name ?? null);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    getHfToken()
      .then(setHf)
      .catch(() => {});
  }, [load]);

  useEffect(() => {
    if (defaultNodeId) setDeployNodeId(defaultNodeId);
  }, [defaultNodeId]);

  useEffect(() => {
    if (!selected) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    getClusterRecipe(selected)
      .then((d) => {
        if (cancelled) return;
        setDetail(d);
        setDeployCompose(d.composeFiles[0]?.path ?? "");
        setDeployResult(null);
        setDeployError(null);
        setDeployArmed(false);
      })
      .catch((err) => {
        if (!cancelled) setError(errMsg(err));
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selected]);

  useEffect(() => {
    if (!deployArmed) return;
    const timer = window.setTimeout(() => setDeployArmed(false), 5000);
    return () => window.clearTimeout(timer);
  }, [deployArmed]);

  const saveHf = async () => {
    setHfInput("");
    try {
      setHf(await setHfToken(hfInput.trim()));
    } catch (err) {
      setError(errMsg(err));
    }
  };

  const doDeploy = async () => {
    if (!selected || !deployNodeId) return;
    setDeploying(true);
    setDeployError(null);
    setDeployResult(null);
    setDeployArmed(false);
    try {
      const out = await deployClusterRecipe(selected, {
        sparkId: deployNodeId,
        composePath: deployCompose || null,
        envExtra,
      });
      setDeployResult(out);
    } catch (err) {
      setDeployError(errMsg(err));
    } finally {
      setDeploying(false);
    }
  };

  const needle = query.trim().toLowerCase();
  const visible = recipes.filter(
    (r) =>
      (!recipesOnly || r.isRecipe) &&
      (!needle || `${r.name} ${r.description}`.toLowerCase().includes(needle))
  );

  return (
    <section className="panel cl-recipes">
      <div className="cl-recipes__head">
        <h2>{t("recipesTitle")}</h2>
        <div className="cl-hf">
          <span className="eyebrow">{t("hfTitle")}</span>
          {hf.configured ? (
            <>
              <span className="cl-badge cl-badge--deepseek">
                {t("hfConfigured")} {hf.hint}
              </span>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() =>
                  void clearHfToken()
                    .then(setHf)
                    .catch((err) => setError(errMsg(err)))
                }
              >
                {t("hfClear")}
              </button>
            </>
          ) : (
            <>
              <input
                type="password"
                value={hfInput}
                placeholder={t("hfPlaceholder")}
                aria-label={t("hfTitle")}
                onChange={(e) => setHfInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && hfInput.trim()) void saveHf();
                }}
              />
              <button type="button" className="btn btn--primary btn--sm" disabled={!hfInput.trim()} onClick={() => void saveHf()}>
                {t("hfSave")}
              </button>
            </>
          )}
        </div>
      </div>
      <p className="cl-hint">{t("hfHint")}</p>
      {githubError ? (
        <p className="cl-hint" role="status">
          {githubError}
        </p>
      ) : null}

      {error ? (
        <div className="cl-error" role="alert">
          {error}
        </div>
      ) : null}

      <div className="cl-recipes__bar">
        <input
          type="search"
          value={query}
          placeholder={t("recipesSearch")}
          aria-label={t("recipesSearch")}
          onChange={(e) => setQuery(e.target.value)}
        />
        <label className="cl-check">
          <input type="checkbox" checked={recipesOnly} onChange={(e) => setRecipesOnly(e.target.checked)} />
          <span>{t("recipesOnly")}</span>
        </label>
        <button type="button" className="btn btn--ghost btn--sm" disabled={loading} onClick={() => void load()}>
          {t("refreshRecipes")}
        </button>
      </div>

      <div className="cl-recipes__grid">
        <div className="cl-recipe-list" role="listbox" aria-label={t("recipesTitle")}>
          {loading && recipes.length === 0 ? <p className="cl-hint">…</p> : null}
          {!loading && visible.length === 0 ? <p className="cl-hint">{t("noRecipes")}</p> : null}
          {visible.map((r) => (
            <button
              key={r.name}
              type="button"
              role="option"
              aria-selected={selected === r.name}
              className={`cl-recipe-row${selected === r.name ? " is-on" : ""}`}
              onClick={() => setSelected(r.name)}
            >
              <span className="cl-recipe-row__top">
                <span className="cl-recipe-row__name mono">{r.name}</span>
                {r.isRecipe ? <span className="cl-badge">{t("recipeBadge")}</span> : null}
                {r.isDeepSeek ? <span className="cl-badge cl-badge--deepseek">{t("deepseekTag")}</span> : null}
                {r.source === "local" ? <span className="cl-badge cl-badge--local">{t("localTag")}</span> : null}
              </span>
              <span className="cl-recipe-row__desc">{r.description || "—"}</span>
              <span className="cl-muted mono">
                ★ {fmtInt(r.stars)}
                {r.pushedAt ? ` · ${fmtDay(Date.parse(r.pushedAt))}` : ""}
                {r.language ? ` · ${r.language}` : ""}
              </span>
            </button>
          ))}
        </div>

        <div className="cl-recipe-detail">
          {detailLoading ? (
            <p className="cl-hint">…</p>
          ) : detail ? (
            <>
              <div className="cl-recipe-detail__head">
                <h3 className="mono">{detail.repo.name}</h3>
                <a href={detail.repo.htmlUrl} target="_blank" rel="noreferrer">
                  GitHub ↗
                </a>
              </div>
              {detail.repo.description ? <p className="cl-hint">{detail.repo.description}</p> : null}

              {detail.composeFiles.length > 0 ? (
                <div className="cl-deploy">
                  <label className="cl-field">
                    <span className="eyebrow">{t("deployOnNode")}</span>
                    <select value={deployNodeId} onChange={(e) => setDeployNodeId(e.target.value)} aria-label={t("deployOnNode")}>
                      {sparks.map((s) => (
                        <option key={s.id} value={s.id} disabled={!s.online}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {detail.composeFiles.length > 1 ? (
                    <label className="cl-field">
                      <span className="eyebrow">{t("recipeCompose")}</span>
                      <select value={deployCompose} onChange={(e) => setDeployCompose(e.target.value)} aria-label={t("recipeCompose")}>
                        {detail.composeFiles.map((f) => (
                          <option key={f.path} value={f.path}>
                            {f.path}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  <label className="cl-field cl-field--wide">
                    <span className="eyebrow">{t("deployEnvExtra")}</span>
                    <textarea rows={2} value={envExtra} onChange={(e) => setEnvExtra(e.target.value)} aria-label={t("deployEnvExtra")} className="cl-env-extra" />
                  </label>
                  <button
                    type="button"
                    className="btn btn--danger btn--sm"
                    disabled={deploying || !deployNodeId}
                    onClick={() => (deployArmed ? void doDeploy() : setDeployArmed(true))}
                  >
                    {deploying ? t("deploying") : deployArmed ? t("deployConfirm") : t("deploy")}
                  </button>
                  <span className="cl-hint">{t("deployHint")}</span>
                  {deployError ? (
                    <div className="cl-error" role="alert">
                      {deployError}
                    </div>
                  ) : null}
                  {deployResult ? (
                    <div className="cl-deploy__result">
                      <span className="cl-muted mono">
                        {deployResult.dir} · {deployResult.runtime} · {deployResult.composePath}
                        {deployResult.hfTokenWritten ? " · HF_TOKEN written" : ""}
                      </span>
                      {deployResult.outputTail ? <pre className="cl-recipe-pre">{deployResult.outputTail}</pre> : null}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {detail.composeFiles.map((f) => (
                <div key={f.path}>
                  <div className="cl-sample__label">
                    {t("recipeCompose")} · <span className="mono">{f.path}</span>
                  </div>
                  <pre className="cl-recipe-pre">{f.content}</pre>
                </div>
              ))}
              {detail.dockerfiles.map((f) => (
                <div key={f.path}>
                  <div className="cl-sample__label">
                    {t("recipeDockerfile")} · <span className="mono">{f.path}</span>
                  </div>
                  <pre className="cl-recipe-pre">{f.content}</pre>
                </div>
              ))}
              {detail.envExample ? (
                <div>
                  <div className="cl-sample__label">
                    {t("recipeEnvExample")} · <span className="mono">{detail.envExample.path}</span>
                  </div>
                  <pre className="cl-recipe-pre">{detail.envExample.content}</pre>
                </div>
              ) : null}
              {detail.prepScript?.content ? (
                <div>
                  <div className="cl-sample__label">
                    {t("prepScript")} · <span className="mono">{detail.prepScript.path}</span>
                  </div>
                  <pre className="cl-recipe-pre">{detail.prepScript.content}</pre>
                </div>
              ) : null}
              {detail.scripts.length > 0 ? (
                <div>
                  <div className="cl-sample__label">{t("recipeScripts")}</div>
                  <div className="cl-chips">
                    {detail.scripts.map((s) => (
                      <span key={s} className="cl-badge mono">
                        {s}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
              {detail.readme ? (
                <div>
                  <div className="cl-sample__label">{t("recipeReadme")}</div>
                  <pre className="cl-recipe-pre cl-recipe-pre--readme">{detail.readme}</pre>
                </div>
              ) : null}
            </>
          ) : visible.length > 0 ? (
            <p className="cl-hint">{t("noRecipes")}</p>
          ) : null}
        </div>
      </div>
    </section>
  );
}
