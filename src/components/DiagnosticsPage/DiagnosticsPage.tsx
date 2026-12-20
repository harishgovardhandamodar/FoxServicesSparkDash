import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchDiagnostics, type Diagnostics } from "../../api/diagnosticsClient";
import { clearDataSource, fetchDataSources, syncDataSource, type DataSources } from "../../api/dataSourcesClient";
import { PanelState } from "../ui/PanelState";
import { Tag } from "../ui/Tag";
import { formatBytes } from "../../shared/formatBytes";
import { formatDuration } from "../../shared/formatDuration";
import { formatSince } from "../../shared/formatSince";
import { formatClockTime } from "../../shared/dateFormat";
import "../../styles/tokens.css";
import "../../styles/diagnostics.css";

const POLL_MS = 15_000;

type Translate = (key: string, opts?: Record<string, unknown>) => string;

function domainLabel(t: Translate, domain: string): string {
  const labels: Record<string, string> = {
    gpu: t("domains.gpu"),
    cpu: t("domains.cpu"),
    ram: t("domains.ram"),
    memory: t("domains.memory"),
    network: t("domains.network"),
    storage: t("domains.storage"),
    residentModels: t("domains.residentModels"),
    llm: t("domains.llm"),
    comfy: t("domains.comfy"),
    tailscale: t("domains.tailscale"),
    attic: t("domains.attic"),
    nas: t("domains.nas"),
    hermes: t("domains.hermes"),
    runtimes: t("domains.runtimes"),
    roce: t("domains.roce"),
  };
  return labels[domain] ?? domain;
}

function fileLabel(t: Translate, label: string): string {
  const labels: Record<string, string> = {
    sparks: t("files.sparks"),
    settings: t("files.settings"),
    secrets: t("files.secrets"),
    gpuMemory: t("files.gpuMemory"),
    storageScans: t("files.storageScans"),
    llmDaily: t("files.llmDaily"),
    tokenTotals: t("files.tokenTotals"),
    foxServicesTokens: t("files.foxServicesTokens"),
    openCodeTokens: t("files.openCodeTokens"),
    fleetEnergy: t("files.fleetEnergy"),
    fleetEnergyMonthly: t("files.fleetEnergyMonthly"),
    metricsHistory: t("files.metricsHistory"),
    alerts: t("files.alerts"),
    modelPrices: t("files.modelPrices"),
  };
  return labels[label] ?? label;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

function ageText(t: Translate, at: number | null, now: number): string {
  if (at == null) return t("never");
  return formatSince(at, now) ?? t("never");
}

function msText(value: number | null): string {
  return value == null ? "—" : `${value} ms`;
}

export function DiagnosticsPage() {
  const { t } = useTranslation("diagnostics");
  const [data, setData] = useState<Diagnostics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [copied, setCopied] = useState<"ok" | "fail" | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [sources, setSources] = useState<DataSources | null>(null);
  const [busySource, setBusySource] = useState<string | null>(null);
  const [confirmClearId, setConfirmClearId] = useState<string | null>(null);
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const copyTimer = useRef<number | undefined>(undefined);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      const fresh = await fetchDiagnostics();
      setData(fresh);
      setError(null);
      setNow(Date.now());
    } catch (e) {
      // Keep the last good snapshot visible; the banner says it is stale.
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRefreshing(false);
    }
    // Data-source status refreshes on the same cadence but never blocks the snapshot above.
    try {
      setSources(await fetchDataSources());
    } catch {
      /* keep the last source status */
    }
  }, []);

  useEffect(() => {
    void load();
    const id = window.setInterval(() => {
      if (!document.hidden) void load();
    }, POLL_MS);
    return () => window.clearInterval(id);
  }, [load]);

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const copyJson = async () => {
    if (!data) return;
    const ok = await copyText(JSON.stringify(data, null, 2));
    setCopied(ok ? "ok" : "fail");
    window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(null), 2000);
  };

  const actOnSource = async (id: string, kind: "sync" | "clear") => {
    setBusySource(id);
    setSourcesError(null);
    try {
      const next = kind === "sync" ? await syncDataSource(id) : await clearDataSource(id);
      setSources(next);
      setConfirmClearId(null);
      setNow(Date.now());
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      setSourcesError(kind === "sync" ? t("sources.syncFailed", { error: detail }) : t("sources.clearFailed", { error: detail }));
    } finally {
      setBusySource(null);
    }
  };

  const sourceTitle = (id: string) =>
    id === "fox-services" ? t("sources.foxServices") : id === "opencode" ? t("sources.openCode") : t("sources.litellm");

  const statusLabel = (status: string) =>
    status === "ok" ? t("collectors.statusOk") : status === "error" ? t("collectors.statusError") : t("collectors.statusUnknown");
  const statusTone = (status: string) => (status === "ok" ? "good" : status === "error" ? "bad" : "warn") as "good" | "bad" | "warn";

  return (
    <div className="tk diag">
      <header className="page-head">
        <div>
          <h1>{t("title")}</h1>
          <p className="page-head__sub">{t("subtitle")}</p>
        </div>
        <div className="page-head__tools">
          {data ? (
            <span className="diag-generated mono">{t("generatedAt", { time: formatClockTime(data.generatedAt, { hour: "2-digit", minute: "2-digit", second: "2-digit" }) })}</span>
          ) : null}
          <button type="button" className="btn btn--sm" onClick={() => void load()} disabled={refreshing}>
            {t("refresh")}
          </button>
          <button type="button" className="btn btn--sm" onClick={() => void copyJson()} disabled={!data}>
            {t("copyJson")}
          </button>
          <span className="diag-copymsg" role="status" aria-live="polite">
            {copied === "ok" ? t("copied") : copied === "fail" ? t("copyFailed") : ""}
          </span>
        </div>
      </header>

      {!data && !error ? <PanelState kind="loading" label={t("loading")} rows={3} /> : null}

      {error ? (
        <PanelState
          kind="error"
          message={t("loadError", { error })}
          retryLabel={t("retry")}
          onRetry={() => void load()}
        />
      ) : null}

      {data ? (
        <>
          <section className="panel tk-card" aria-labelledby="diag-process-title">
            <h2 id="diag-process-title" className="tk-card__title">
              {t("process.title")}
            </h2>
            <dl className="diag-stats">
              <div>
                <dt>{t("process.version")}</dt>
                <dd className="mono">{data.version ?? "—"}</dd>
              </div>
              <div>
                <dt>{t("process.uptime")}</dt>
                <dd className="mono">{formatDuration(data.process.uptimeSeconds * 1000)}</dd>
              </div>
              <div>
                <dt>{t("process.node")}</dt>
                <dd className="mono">{data.process.nodeVersion}</dd>
              </div>
              <div>
                <dt>{t("process.platform")}</dt>
                <dd className="mono">
                  {data.process.platform}/{data.process.arch}
                </dd>
              </div>
              <div>
                <dt>{t("process.memoryRss")}</dt>
                <dd className="mono">{formatBytes(data.process.memory.rssBytes)}</dd>
              </div>
              <div>
                <dt>{t("process.heapUsed")}</dt>
                <dd className="mono">{formatBytes(data.process.memory.heapUsedBytes)}</dd>
              </div>
              <div>
                <dt>{t("process.heapTotal")}</dt>
                <dd className="mono">{formatBytes(data.process.memory.heapTotalBytes)}</dd>
              </div>
            </dl>
            <h3 className="tk-card__title diag-subhead">{t("eventLoop.title")}</h3>
            <dl className="diag-stats">
              <div>
                <dt>{t("eventLoop.mean")}</dt>
                <dd className="mono">{msText(data.eventLoop?.meanMs ?? null)}</dd>
              </div>
              <div>
                <dt>{t("eventLoop.p50")}</dt>
                <dd className="mono">{msText(data.eventLoop?.p50Ms ?? null)}</dd>
              </div>
              <div>
                <dt>{t("eventLoop.p99")}</dt>
                <dd className="mono">{msText(data.eventLoop?.p99Ms ?? null)}</dd>
              </div>
              <div>
                <dt>{t("eventLoop.max")}</dt>
                <dd className="mono">{msText(data.eventLoop?.maxMs ?? null)}</dd>
              </div>
            </dl>
          </section>

          {data.collectors.length === 0 ? (
            <PanelState kind="empty" title={t("collectors.emptyTitle")} message={t("collectors.empty")} />
          ) : (
            data.collectors.map((collector) => (
              <section key={collector.sparkId} className="panel tk-card" aria-labelledby={`diag-${collector.sparkId}`}>
                <div className="tk-card__head">
                  <div>
                    <h2 id={`diag-${collector.sparkId}`} className="tk-card__title">
                      {collector.name}
                    </h2>
                  </div>
                  <Tag tone={collector.online ? "good" : "bad"}>
                    {collector.online ? t("collectors.online") : t("collectors.offline")}
                  </Tag>
                </div>
                <div className="tk-scroll">
                  <table className="tk-table">
                    <thead>
                      <tr>
                        <th scope="col">{t("collectors.domain")}</th>
                        <th scope="col">{t("collectors.status")}</th>
                        <th scope="col">{t("collectors.lastSuccess")}</th>
                        <th scope="col">{t("collectors.lastPoll")}</th>
                        <th scope="col">{t("collectors.lastDuration")}</th>
                        <th scope="col">{t("collectors.pollInterval")}</th>
                        <th scope="col">{t("collectors.lastError")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {Object.entries(collector.domains).map(([domain, d]) => (
                        <tr key={domain}>
                          <td>{domainLabel(t, domain)}</td>
                          <td>
                            <Tag tone={statusTone(d.status)}>{statusLabel(d.status)}</Tag>
                          </td>
                          <td className="mono">{ageText(t, d.lastSuccessAt, now)}</td>
                          <td className="mono">{ageText(t, d.lastPollAt, now)}</td>
                          <td className="mono">{d.lastDurationMs == null ? "—" : formatDuration(d.lastDurationMs)}</td>
                          <td className="mono">{d.pollIntervalMs == null ? "—" : formatDuration(d.pollIntervalMs)}</td>
                          <td className="diag-error">
                            {d.lastError ? (
                              <>
                                <span>{d.lastError.message}</span>{" "}
                                <span className="mono diag-err-when">{ageText(t, d.lastError.at, now)}</span>
                              </>
                            ) : (
                              "—"
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            ))
          )}

          {sources ? (
            <section className="panel tk-card" aria-labelledby="diag-sources-title">
              <h2 id="diag-sources-title" className="tk-card__title">
                {t("sources.title")}
              </h2>
              <p className="tk-card__sub">
                {t("sources.retention", {
                  hours: sources.retention.tokenHistoryHours,
                  days: sources.retention.tokenHistoryDays,
                  tiers: sources.retention.metricsTiers.map((tier) => `${tier.stepMinutes}m/${tier.retentionHours}h`).join(" · "),
                })}
              </p>
              {sourcesError ? (
                <p className="diag-error" role="alert">
                  {sourcesError}
                </p>
              ) : null}
              {sources.sources.map((source) => (
                <div key={source.id} className="diag-source">
                  <div className="tk-card__head">
                    <div>
                      <h3 className="tk-card__title">{sourceTitle(source.id)}</h3>
                      <span className="diag-source__state">
                        <Tag tone={source.configured ? "good" : "neutral"}>
                          {source.configured ? t("sources.configured") : t("sources.notConfigured")}
                        </Tag>
                      </span>
                    </div>
                    <div className="diag-source__actions">
                      <button
                        type="button"
                        className="btn btn--sm"
                        disabled={busySource === source.id}
                        onClick={() => void actOnSource(source.id, "sync")}
                      >
                        {t("sources.sync")}
                      </button>
                      {confirmClearId === source.id ? (
                        <>
                          <button
                            type="button"
                            className="btn btn--sm diag-danger"
                            disabled={busySource === source.id}
                            onClick={() => void actOnSource(source.id, "clear")}
                          >
                            {t("sources.confirmClear")}
                          </button>
                          <button
                            type="button"
                            className="btn btn--sm btn--ghost"
                            disabled={busySource === source.id}
                            onClick={() => setConfirmClearId(null)}
                          >
                            {t("sources.cancel")}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn btn--sm btn--ghost"
                          disabled={busySource === source.id}
                          onClick={() => setConfirmClearId(source.id)}
                        >
                          {t("sources.clear")}
                        </button>
                      )}
                    </div>
                  </div>
                  {source.entries.length === 0 ? (
                    <p className="tk-card__sub">{t("sources.noEntries")}</p>
                  ) : (
                    <ul className="diag-source__entries">
                      {source.entries.map((entry) => (
                        <li key={entry.key}>
                          <span className="mono">{entry.label}</span>
                          {entry.detail ? <span className="diag-filename"> · {entry.detail}</span> : null}
                          {entry.cursor != null ? (
                            <span>
                              {" · "}
                              {t("sources.cursor")}: <span className="mono">{entry.cursor}</span>
                            </span>
                          ) : null}
                          {entry.hashPrefix ? (
                            <span>
                              {" · "}
                              {t("sources.hash")}: <span className="mono">{entry.hashPrefix}</span>
                            </span>
                          ) : null}
                          {entry.fetchedAt != null ? (
                            <span>
                              {" · "}
                              {t("sources.fetched")}: <span className="mono">{ageText(t, entry.fetchedAt, now)}</span>
                            </span>
                          ) : null}
                          {entry.models != null ? <span> · {t("sources.models", { count: entry.models })}</span> : null}
                          {entry.stale ? <span className="diag-error"> · {t("sources.stale")}</span> : null}
                          {entry.lastImportAt != null ? (
                            <span>
                              {" · "}
                              {t("sources.lastImport")}: <span className="mono">{ageText(t, entry.lastImportAt, now)}</span>
                            </span>
                          ) : null}
                          {entry.lastSuccessAt != null ? (
                            <span>
                              {" · "}
                              {t("sources.lastSuccess")}: <span className="mono">{ageText(t, entry.lastSuccessAt, now)}</span>
                            </span>
                          ) : entry.lastPollAt != null ? (
                            <span>
                              {" · "}
                              {t("sources.lastPoll")}: <span className="mono">{ageText(t, entry.lastPollAt, now)}</span>
                            </span>
                          ) : null}
                          {entry.lastError ? (
                            <span className="diag-error">
                              {" · "}
                              {entry.lastError.message} <span className="mono diag-err-when">{ageText(t, entry.lastError.at, now)}</span>
                            </span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  )}
                  {source.id === "litellm" && !source.configured ? (
                    <p className="tk-card__sub diag-error">{t("sources.refreshDisabled")}</p>
                  ) : null}
                </div>
              ))}
            </section>
          ) : null}

          <section className="panel tk-card" aria-labelledby="diag-files-title">
            <h2 id="diag-files-title" className="tk-card__title">
              {t("files.title")}
            </h2>
            <div className="tk-scroll">
              <table className="tk-table">
                <thead>
                  <tr>
                    <th scope="col">{t("files.file")}</th>
                    <th scope="col">{t("files.size")}</th>
                    <th scope="col">{t("files.modified")}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.stateFiles.map((f) => (
                    <tr key={f.label}>
                      <td>
                        {fileLabel(t, f.label)}{" "}
                        <span className="mono diag-filename">{f.exists ? f.name : `(${t("files.missing")})`}</span>
                      </td>
                      <td className="mono">{f.exists ? formatBytes(f.bytes) : "—"}</td>
                      <td className="mono">{f.modifiedAt ? new Date(f.modifiedAt).toLocaleString() : "—"}</td>
                    </tr>
                  ))}
                  <tr>
                    <td>
                      <b>{t("files.total")}</b>
                    </td>
                    <td className="mono">
                      <b>{formatBytes(data.stateTotalBytes)}</b>
                    </td>
                    <td />
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section className="panel tk-card" aria-labelledby="diag-writes-title">
            <h2 id="diag-writes-title" className="tk-card__title">
              {t("files.writeTitle")}
            </h2>
            {data.writeFailures.length === 0 ? (
              <p className="tk-card__sub">{t("files.writeEmpty")}</p>
            ) : (
              <div className="tk-scroll">
                <table className="tk-table">
                  <thead>
                    <tr>
                      <th scope="col">{t("files.file")}</th>
                      <th scope="col">{t("files.modified")}</th>
                      <th scope="col">{t("collectors.lastError")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.writeFailures.map((f, i) => (
                      <tr key={`${f.name}-${f.at}-${i}`}>
                        <td className="mono">{f.name}</td>
                        <td className="mono">{new Date(f.at).toLocaleString()}</td>
                        <td className="diag-error">{f.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
