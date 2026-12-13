import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "../../../styles/benchpages.css";
import type {
  PodmanVllmContainer,
  PodmanVllmListResponse,
  SparkSnapshot,
} from "../../../api/types";
import { listPodmanVllm } from "../../../api/client";
import { isWorkerSpark } from "../../../api/sparkRole";
import { SparkChips, useBenchSparks } from "../SparkChips";
import { PageEmpty } from "./pageParts";
import { Tag } from "../../ui/Tag";
import { BoxIcon, RotateIcon } from "../../ui/icons";
import { BenchmarkDialog } from "../../SparkPage/BenchmarkDialog";
import { PrefillBenchDialog } from "../../SparkPage/PrefillBenchDialog";
import { QualityBenchDialog } from "../../SparkPage/QualityBenchDialog";
import { useStickyHeight } from "./useStickyHeight";

type BenchKind = "decode" | "prefill" | "quality";

interface Selection {
  container: PodmanVllmContainer;
  kind: BenchKind;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The model ids the dialog can offer: the live probe, else what the command line names. */
function modelChoices(container: PodmanVllmContainer): string[] {
  if (container.modelIds.length) return [...container.modelIds];
  const known = container.servedModel || container.model;
  return known ? [known] : [];
}

/**
 * vLLM (Podman) page: find the vLLM OpenAI servers running in Podman containers on the chosen
 * Spark, show each published endpoint and the models it serves, then run Decode, Prefill or
 * Quality against one without starting or stopping the container.
 */
export function PodmanVllmPage({
  spark,
  benchShareImage = false,
}: {
  spark: SparkSnapshot | null;
  benchShareImage?: boolean;
}) {
  const { t } = useTranslation("benchmarks");
  const benchSparks = useBenchSparks();
  const [data, setData] = useState<PodmanVllmListResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const requestId = useRef(0);
  const sparkId = spark?.id ?? null;
  const bodyRef = useStickyHeight(sparkId ?? "");

  const load = useCallback(
    async (probe: boolean) => {
      if (!sparkId) return;
      const id = ++requestId.current;
      setLoading(true);
      setError(null);
      try {
        const result = await listPodmanVllm(sparkId, probe);
        if (id !== requestId.current) return;
        setData(result);
      } catch (err) {
        if (id !== requestId.current) return;
        setData(null);
        setError(errorText(err));
      } finally {
        if (id === requestId.current) setLoading(false);
      }
    },
    [sparkId]
  );

  // A new Spark is a new fleet of containers: drop the old list and any open run.
  useEffect(() => {
    setData(null);
    setError(null);
    setSelection(null);
    void load(true);
    return () => {
      requestId.current += 1;
    };
  }, [load]);

  const pick = (container: PodmanVllmContainer, kind: BenchKind) => {
    setSelection({ container, kind });
  };

  const notices = [];
  if (spark && !spark.online) {
    notices.push(
      <p className="bp-notice bp-notice--warn" key="offline">
        <strong>{t("podman.offlineTitle", { name: spark.name })}</strong>{" "}
        {t("podman.offlineBody")}
      </p>
    );
  } else if (spark && isWorkerSpark(spark)) {
    notices.push(
      <p className="bp-notice bp-notice--warn" key="worker">
        <strong>{t("podman.workerTitle", { name: spark.name })}</strong>{" "}
        {t("podman.workerBody")}
      </p>
    );
  }

  if (!spark) {
    return (
      <PageEmpty title={t("target.noSparkTitle")}>
        {t("target.noSparkBody")}
      </PageEmpty>
    );
  }

  const chips = benchSparks.sparks.length ? benchSparks.sparks : [spark];

  if (selection) {
    const { container, kind } = selection;
    const port = container.hostPort ?? container.containerPort ?? 0;
    const models = modelChoices(container);
    const modelId =
      (container.servedModel && models.includes(container.servedModel)
        ? container.servedModel
        : null) ?? models[0] ?? container.model ?? null;
    const kindLabel = (k: BenchKind) =>
      k === "decode"
        ? t("catalog.decode.label")
        : k === "prefill"
          ? t("catalog.prefill.label")
          : t("catalog.quality.label");
    const body =
      kind === "prefill" ? (
        <PrefillBenchDialog
          key={`${container.id}:prefill`}
          variant="page"
          sparkId={spark.id}
          llmPort={port}
          modelId={modelId}
          contextLength={container.contextLength}
          podmanContainer={container.id}
          shareImage={benchShareImage}
          sparkName={spark.name}
          engine={container.kind === "ollama" ? "ollama" : "vllm"}
        />
      ) : kind === "quality" ? (
        <QualityBenchDialog
          key={`${container.id}:quality`}
          variant="page"
          sparkId={spark.id}
          llmPort={port}
          modelId={modelId}
          contextLength={container.contextLength}
          podmanContainer={container.id}
          sparkName={spark.name}
          engine={container.kind === "ollama" ? "ollama" : "vllm"}
        />
      ) : (
        <BenchmarkDialog
          key={`${container.id}:decode`}
          variant="page"
          sparkId={spark.id}
          llmPort={port}
          modelId={modelId}
          models={models}
          podmanContainer={container.id}
          shareImage={benchShareImage}
          sparkName={spark.name}
          engine={container.kind === "ollama" ? "ollama" : "vllm"}
          liveTps={null}
        />
      );

    return (
      <div className="bp">
        <section className="panel bp-target" aria-label={t("podman.aria")}>
          <div className="bp-target__row">
            <button
              type="button"
              className="btn btn--sm btn--ghost"
              onClick={() => setSelection(null)}
            >
              {t("podman.back")}
            </button>
            <Tag tone="acc" title={container.image}>
              {container.name}
            </Tag>
            {container.servedModel ? <Tag>{container.servedModel}</Tag> : null}
            {container.contextLength ? (
              <Tag>{t("podman.context", { context: container.contextLength.toLocaleString() })}</Tag>
            ) : null}
          </div>
          <div className="bp-target__row" role="group" aria-label={t("podman.benchAria")}>
            {(["decode", "prefill", "quality"] as const).map((k) => (
              <button
                key={k}
                type="button"
                className={`bench-runon__chip${k === kind ? " is-on" : ""}`}
                aria-pressed={k === kind}
                onClick={() => pick(container, k)}
              >
                {kindLabel(k)}
              </button>
            ))}
          </div>
          <p className="bp-hint">{t("podman.selectedHint")}</p>
        </section>
        <div ref={bodyRef}>{body}</div>
      </div>
    );
  }

  const containers = data?.containers ?? [];
  return (
    <div className="bp">
      <section className="panel bp-target" aria-label={t("podman.aria")}>
        <div className="bp-target__row">
          <span className="eyebrow">{t("page.runOn")}</span>
          <SparkChips
            sparks={chips}
            activeId={spark.id}
            onSelect={benchSparks.onSelect}
          />
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => void load(true)}
            disabled={loading}
          >
            <RotateIcon className="h-3.5 w-3.5" />
            {loading ? t("podman.scanning") : t("podman.refresh")}
          </button>
          {data?.unit ? (
            <Tag>{data.unit.isLocal ? t("podman.local") : data.unit.host}</Tag>
          ) : null}
          {data ? (
            <Tag tone={data.available ? "info" : "warn"}>
              {data.available
                ? t("podman.count", { count: containers.length })
                : t("podman.unavailable")}
            </Tag>
          ) : null}
        </div>
        {notices}
        {error ? (
          <p className="bp-notice bp-notice--warn">
            <strong>{t("podman.errorTitle")}</strong> {error}
          </p>
        ) : null}
        {data && !data.available ? (
          <p className="bp-notice bp-notice--warn">
            <strong>{t("podman.unavailableTitle")}</strong>{" "}
            {data.error ? `${data.error} ` : ""}
            {t("podman.unavailableBody")}
          </p>
        ) : null}
        <p className="bp-hint">{t("podman.hint")}</p>
      </section>

      {!data && loading ? (
        <PageEmpty title={t("podman.scanningTitle")}>{t("podman.scanningBody")}</PageEmpty>
      ) : null}

      {data && data.available && containers.length === 0 ? (
        <PageEmpty title={t("podman.emptyTitle")}>{t("podman.emptyBody")}</PageEmpty>
      ) : null}

      {containers.length ? (
        <div className="bp-vllm-list">
          {containers.map((container) => {
            const models = modelChoices(container);
            const port = container.hostPort ?? container.containerPort;
            const runnable = container.running && port != null;
            const endpointTone =
              container.endpointAvailable === true
                ? "good"
                : container.endpointAvailable === false
                  ? "bad"
                  : "neutral";
            const endpointLabel =
              container.endpointAvailable === true
                ? t("podman.endpointOk")
                : container.endpointAvailable === false
                  ? t("podman.endpointFailed")
                  : t("podman.endpointUnknown");
            return (
              <article className="panel bp-card bp-vllm" key={container.id}>
                <div className="bp-card__head">
                  <span className="eyebrow">
                    <BoxIcon className="h-3.5 w-3.5" /> {container.name}
                  </span>
                  <div className="bp-card__tools">
                    <Tag tone={container.running ? "good" : "warn"}>
                      {container.running
                        ? t("podman.running")
                        : container.state || t("podman.stopped")}
                    </Tag>
                    <Tag tone={endpointTone} title={container.endpointError ?? undefined}>
                      {endpointLabel}
                    </Tag>
                  </div>
                </div>
                <div className="bp-vllm__meta">
                  <Tag>
                    {container.runtime === "docker"
                      ? t("podman.runtimeDocker")
                      : container.runtime === "native"
                        ? t("podman.runtimeNative")
                        : t("podman.runtimePodman")}
                  </Tag>
                  {container.kind === "ollama" ? (
                    <Tag tone="acc">{t("podman.kindOllama")}</Tag>
                  ) : null}
                  <Tag title={container.image}>{container.image || t("podman.unknownImage")}</Tag>
                  {port != null ? (
                    <Tag title={container.hostIp ?? undefined}>
                      {t("podman.published", {
                        host: container.hostPort ?? port,
                        container: container.containerPort ?? port,
                      })}
                    </Tag>
                  ) : (
                    <Tag tone="warn">{t("podman.noPort")}</Tag>
                  )}
                  {container.servedModel ? <Tag tone="acc">{container.servedModel}</Tag> : null}
                  {container.contextLength ? (
                    <Tag>
                      {t("podman.context", { context: container.contextLength.toLocaleString() })}
                    </Tag>
                  ) : null}
                  {models.length ? (
                    <Tag>{t("podman.models", { count: models.length })}</Tag>
                  ) : null}
                </div>
                {container.endpointError ? (
                  <p className="bp-vllm__error">{container.endpointError}</p>
                ) : null}
                <div className="bp-vllm__actions">
                  {(["decode", "prefill", "quality"] as const).map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      className={`btn btn--sm${kind === "decode" ? " btn--primary" : ""}`}
                      disabled={!runnable}
                      title={runnable ? undefined : t("podman.notRunnable")}
                      onClick={() => pick(container, kind)}
                    >
                      {kind === "decode"
                        ? t("catalog.decode.label")
                        : kind === "prefill"
                          ? t("catalog.prefill.label")
                          : t("catalog.quality.label")}
                    </button>
                  ))}
                </div>
              </article>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
