import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchDiagnostics, type Diagnostics } from "../../api/diagnosticsClient";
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
