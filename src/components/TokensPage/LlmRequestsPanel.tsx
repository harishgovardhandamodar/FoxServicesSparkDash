import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchLlmRequests } from "../../api/llmTokenClient";
import type { LlmRequestsResponse } from "../../api/llmTokenTypes";
import { formatTokensCompact } from "../../shared/tokenFormat";
import { Tag, type TagTone } from "../ui/Tag";

const POLL_MS = 30_000;
const SHOWN_MAX = 100;
const APP_COLORS = ["var(--color-accent)", "var(--color-info)", "var(--color-violet)", "var(--color-success)", "var(--color-warning)"];
const fmt = formatTokensCompact;

function statusTone(status: string | null): TagTone {
  if (status === "complete") return "good";
  if (status === "running") return "info";
  if (status && ["failed", "upstream_error", "timeout", "cancelled"].includes(status)) return "bad";
  return "neutral";
}

function fmtDuration(ms: number): string {
  if (!ms) return "—";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/**
 * Recent LLM requests captured by the Fox-services gateways (:8210), newest
 * first, filterable by the responsible (capturing/serving) node. Rows are the
 * server's sanitized whitelist — prompt text is never among them. Renders
 * nothing when no gateway is configured.
 */
export function LlmRequestsPanel() {
  const { t, i18n } = useTranslation("statistics");
  const [data, setData] = useState<LlmRequestsResponse | null>(null);
  const [node, setNode] = useState<string>("all");
  const [serviceFilter, setServiceFilter] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const run = () => {
      fetchLlmRequests()
        .then((r) => { if (!cancelled) setData(r); })
        .catch(() => { /* panel stays at its last state; the page surfaces load errors itself */ });
    };
    run();
    const id = setInterval(() => { if (!document.hidden) run(); }, POLL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, []);

  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of data?.requests ?? []) m.set(r.gateway, (m.get(r.gateway) ?? 0) + 1);
    return m;
  }, [data]);

  if (!data?.enabled || data.gateways.length === 0) return null;

  const nodeRows = node === "all" ? data.requests : data.requests.filter((r) => r.gateway === node);
  const filtered = serviceFilter == null ? nodeRows : nodeRows.filter((r) => (r.service ?? "") === serviceFilter);
  const shown = filtered.slice(0, SHOWN_MAX);

  // Distribution by app, grouped on the gateway's own `service` attribution
  // (the same grouping as fox-services' /api/stats/by-service), over the
  // retained rows for the selected node. Tokens decide the order; when every
  // row is zero-token (probes), request counts decide the bar widths instead.
  const appLabel = (service: string) =>
    service && service !== "gateway-unknown" ? service : t("tokens.requestsUnknownApp");
  const distribution = (() => {
    const byService = new Map<string, { requests: number; tokens: number }>();
    for (const r of nodeRows) {
      const key = r.service ?? "";
      const entry = byService.get(key) ?? { requests: 0, tokens: 0 };
      entry.requests += 1;
      entry.tokens += r.totalTokens || 0;
      byService.set(key, entry);
    }
    const totalTokens = [...byService.values()].reduce((sum, e) => sum + e.tokens, 0);
    const totalRequests = nodeRows.length;
    return [...byService.entries()]
      .map(([service, e], i) => ({
        service,
        ...e,
        color: service === "gateway-unknown" || service === "" ? "var(--color-faint)" : APP_COLORS[i % APP_COLORS.length],
        share: totalTokens > 0 ? e.tokens / totalTokens : totalRequests > 0 ? e.requests / totalRequests : 0,
      }))
      .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests);
  })();
  const timeFmt = new Intl.DateTimeFormat(i18n.language, { dateStyle: "short", timeStyle: "medium" });

  return (
    <section className="panel tk-card" aria-labelledby="tk-requests-title">
      <div className="tk-card__head">
        <div>
          <h2 id="tk-requests-title" className="tk-card__title">
            {t("tokens.requestsTitle")}
          </h2>
          <p className="tk-card__sub">{t("tokens.requestsSub", { count: filtered.length })}</p>
        </div>
        <div className="seg" role="group" aria-label={t("tokens.requestsNodeFilter")}>
          <button
            type="button"
            className={node === "all" ? "is-on" : undefined}
            aria-pressed={node === "all"}
            onClick={() => setNode("all")}
          >
            {t("tokens.requestsAllNodes")} ({data.requests.length})
          </button>
          {data.gateways.map((g) => (
            <button
              key={g.sourceId}
              type="button"
              className={node === g.sourceId ? "is-on" : undefined}
              aria-pressed={node === g.sourceId}
              onClick={() => setNode(g.sourceId)}
              title={g.label}
            >
              {g.host ?? g.label} ({counts.get(g.sourceId) ?? 0})
            </button>
          ))}
        </div>
      </div>
      {distribution.length > 0 ? (
        <div className="tk-reqdist">
          <span className="tk-reqdist__title">{t("tokens.requestsByApp")}</span>
          <div className="tk-reqdist__bar" role="img" aria-label={t("tokens.requestsByApp")}>
            {distribution.map((d) => (
              <span key={d.service} className="tk-reqdist__seg" style={{ width: `${Math.max(0, d.share * 100)}%`, background: d.color }} />
            ))}
          </div>
          <ul className="tk-reqdist__chips">
            {distribution.map((d) => (
              <li key={d.service}>
                <button
                  type="button"
                  className={`tk-reqdist__chip${serviceFilter === d.service ? " is-on" : ""}`}
                  aria-pressed={serviceFilter === d.service}
                  title={appLabel(d.service)}
                  onClick={() => setServiceFilter((cur) => (cur === d.service ? null : d.service))}
                >
                  <span className="tk-reqdist__dot" style={{ background: d.color }} aria-hidden="true" />
                  <span>{appLabel(d.service)}</span>
                  <span className="tk-reqdist__meta mono">
                    {d.requests} · {fmt(d.tokens)} · {Math.round(d.share * 100)}%
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {shown.length === 0 ? (
        <p className="tk-card__sub">{t("tokens.requestsEmpty")}</p>
      ) : (
        <div className="tk-scroll" tabIndex={0} role="region" aria-label={t("tokens.requestsTitle")}>
          <table className="tk-table">
            <caption className="tk-sr">{t("tokens.requestsTitle")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("tokens.requestsTime")}</th>
                <th scope="col">{t("tokens.requestsNode")}</th>
                <th scope="col">{t("tokens.table.model")}</th>
                <th scope="col">{t("tokens.requestsService")}</th>
                <th scope="col" className="is-num">{t("tokens.table.total")}</th>
                <th scope="col" className="is-num">{t("tokens.requestsDuration")}</th>
                <th scope="col">{t("tokens.requestsStatus")}</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={`${r.gateway}:${r.id}`}>
                  <td className="mono">{r.ts ? timeFmt.format(new Date(r.ts)) : "—"}</td>
                  <td title={r.servingNodeId ? `${r.servingNodeId}${r.routeReason ? `\n${r.routeReason}` : ""}` : (r.routeReason ?? undefined)}>
                    {r.host ?? r.gatewayLabel}
                  </td>
                  <td className="mono" title={r.originalModel && r.originalModel !== r.model ? r.originalModel : undefined}>
                    {r.model ?? "—"}
                  </td>
                  <td className="tk-faint" title={r.userAgent ?? undefined}>{appLabel(r.service ?? "")}</td>
                  <td className="is-num mono" title={`${r.promptTokens.toLocaleString()} prompt / ${r.completionTokens.toLocaleString()} completion`}>
                    {fmt(r.totalTokens)}
                  </td>
                  <td className="is-num mono">{fmtDuration(r.durationMs)}</td>
                  <td>
                    <Tag tone={statusTone(r.status)} title={r.failReason ?? undefined}>{r.status ?? "—"}</Tag>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {filtered.length > shown.length ? (
        <p className="tk-card__sub">{t("tokens.requestsTruncated", { shown: shown.length, total: filtered.length })}</p>
      ) : null}
    </section>
  );
}
