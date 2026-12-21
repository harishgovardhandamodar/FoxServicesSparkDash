import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";
import { maskSensitiveText, usePrivacyMode } from "../../shared/privacy";
import { useTranslation } from "react-i18next";
import { fetchTokenChart, resetTokenTotals, type TokenChartData } from "../../api/client";
import { useTokenUsage } from "../../api/sharedQueries";
import { ViewPresetBar } from "../shell/ViewPresetBar";
import { CopyViewLinkButton } from "../shell/CopyViewLinkButton";
import { CustomRangePicker, isoDaysAgo, todayIso } from "../shell/CustomRangePicker";
import { onViewParamsChange, readViewParam, writeViewParams } from "../../shared/urlState";
import { pushViewUrl } from "../../shared/urlState";
import { useEventMarkers } from "../../hooks/useEventMarkers";
import type { ChartMarker } from "../ui/chartScale";
import { RANGE_STORAGE_KEYS, readStoredRange, storeRange } from "../../api/preferencesSync";
import { ClearMenu, type ClearChoice } from "../ui/ClearMenu";
import { DataStatus } from "../ui/DataStatus";
import { PanelState } from "../ui/PanelState";
import type { SparkSnapshot, TokenHistory } from "../../api/types";
import { formatTokensCompact } from "../../shared/tokenFormat";
import { resolveHourCycle, useHourCyclePreference } from "../../shared/dateFormat";
import { isExternalTokenSource } from "../../shared/tokenSources";
import { csvFilename, downloadCsv } from "../../shared/download";
import { StackedBarChart, type BarBucket, type BarSeries } from "../ui/StackedBarChart";
import { EndpointTable, ModelTable } from "./TokenTables";
import { LlmRequestsPanel } from "./LlmRequestsPanel";
import {
  OTHER_ID,
  RANGES,
  bucketLabel,
  hourKey,
  dayKey,
  bucketTitle,
  bucketTotals,
  buildCsv,
  buildInsights,
  compare,
  endpointRows,
  entriesFromTotals,
  filterTokenHistory,
  filterTokenSeries,
  fmtPct,
  groupBuckets,
  hasOpenCodeUsage,
  lastSeenByModel,
  modelRows,
  rowsIn,
  summarize,
  tallyOf,
  trackedBuckets,
  windowFor,
  type Comparison,
  type GroupBy,
  type RangeKey,
  type Summary,
  type TokenInsightLabels,
} from "./tokenStats";
import "../../styles/tokens.css";

const INCLUDE_OPENCODE_KEY = "foxdash.tokens.includeOpenCode";
const fmt = formatTokensCompact;

function loadIncludeOpenCode(): boolean {
  try {
    return localStorage.getItem(INCLUDE_OPENCODE_KEY) !== "0";
  } catch {
    return true;
  }
}

const TYPE_COLORS: Record<string, string> = {
  generated: "var(--color-accent)",
  cached: "var(--color-info)",
  computed: "var(--color-violet)",
  unreported: "var(--color-faint)",
};
const GROUP_COLORS = ["var(--color-accent)", "var(--color-info)", "var(--color-violet)", "var(--color-success)", "var(--color-warning)"];

export function TokensPage({ sparks, onSelectSpark }: { sparks: SparkSnapshot[]; onSelectSpark?: (id: string) => void }) {
  const { t, i18n } = useTranslation("statistics");
  const [range, setRangeState] = useState<RangeKey>(() => {
    const fromUrl = readViewParam("range");
    return fromUrl && RANGES.some((r) => r.key === fromUrl)
      ? (fromUrl as RangeKey)
      : readStoredRange(RANGE_STORAGE_KEYS.rangeTokens, RANGES.map((r) => r.key), "7d");
  });
  const setRange = (next: RangeKey) => {
    setRangeState(next);
    storeRange(RANGE_STORAGE_KEYS.rangeTokens, next);
  };
  const [groupBy, setGroupBy] = useState<GroupBy>(() => {
    const g = readViewParam("group");
    return g === "type" || g === "model" || g === "spark" ? g : "type";
  });
  const [includeOpenCode, setIncludeOpenCode] = useState(loadIncludeOpenCode);
  const [query, setQuery] = useState(() => readViewParam("q") ?? "");
  const [customRange, setCustomRange] = useState<{ start: string; end: string }>(() => {
    const urlStart = readViewParam("customStart");
    const urlEnd = readViewParam("customEnd");
    if (urlStart && urlEnd) return { start: urlStart, end: urlEnd };
    try {
      const raw = localStorage.getItem("foxdash.range.custom");
      const parsed = raw ? (JSON.parse(raw) as { start?: string; end?: string }) : null;
      if (parsed?.start && parsed?.end) return { start: parsed.start, end: parsed.end };
    } catch {
      /* ignore */
    }
    return { start: isoDaysAgo(6), end: todayIso() };
  });
  const [bucketKey, setBucketKey] = useState<string | null>(null);
  const { data, error, refresh } = useTokenUsage();
  const [copyMsg, setCopyMsg] = useState<{ ok: boolean; count: number } | null>(null);
  const hourCycle = resolveHourCycle(useHourCyclePreference(), i18n.language);
  const hideSensitive = usePrivacyMode();
  const { t: tShell } = useTranslation("shell");

  useEffect(() => {
    writeViewParams({
      range,
      group: groupBy,
      q: query.trim() || null,
      customStart: range === "custom" ? customRange.start : null,
      customEnd: range === "custom" ? customRange.end : null,
    });
  }, [range, groupBy, query, customRange]);

  useEffect(
    () =>
      onViewParamsChange(() => {
        const r = readViewParam("range");
        if (r && RANGES.some((x) => x.key === r)) setRangeState(r as RangeKey);
        const g = readViewParam("group");
        if (g === "type" || g === "model" || g === "spark") setGroupBy(g);
        setQuery(readViewParam("q") ?? "");
        const cs = readViewParam("customStart");
        const ce = readViewParam("customEnd");
        if (cs && ce) setCustomRange({ start: cs, end: ce });
      }),
    []
  );

  const toggleIncludeOpenCode = useCallback((checked: boolean) => {
    setIncludeOpenCode(checked);
    try {
      localStorage.setItem(INCLUDE_OPENCODE_KEY, checked ? "1" : "0");
    } catch {
      /* private mode: the toggle still applies for this page view */
    }
  }, []);


  useEffect(() => {
    if (!copyMsg) return;
    const t = setTimeout(() => setCopyMsg(null), 4000);
    return () => clearTimeout(t);
  }, [copyMsg]);

  const sparkNames = useMemo(() => new Map(sparks.map((s) => [s.id, s.name])), [sparks]);
  const openCodeAvailable = useMemo(() => hasOpenCodeUsage(data?.history, data?.lifetime), [data]);
  const seriesLabels = useMemo(() => {
    const labels = new Map<string, string>();
    for (const s of data?.lifetime ?? []) {
      if (s.label) labels.set(s.sparkId, maskSensitiveText(s.label, hideSensitive));
    }
    return labels;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, hideSensitive]);
  const tokenResetChoices = useMemo<ClearChoice<string | undefined>[]>(
    () => [
      { id: "all", label: t("tokens.allSparks"), ask: t("tokens.resetAll"), arg: undefined },
      ...sparks.map((s) => ({ id: s.id, label: s.name, ask: t("tokens.resetSpark", { name: s.name }), arg: s.id })),
    ],
    [sparks, t]
  );
  const sparkName = useCallback((id: string) => sparkNames.get(id) || seriesLabels.get(id) || id, [sparkNames, seriesLabels]);
  const knownSpark = useCallback((id: string) => sparkNames.has(id), [sparkNames]);

  const view = useMemo(() => {
    if (!data) return null;
    const { at } = data;
    const history = filterTokenHistory(data.history, includeOpenCode);
    const lifetime = data.lifetime ? filterTokenSeries(data.lifetime, includeOpenCode) : null;
    const w = windowFor(range, history, at, range === "custom" ? { startKey: customRange.start, endKey: customRange.end } : undefined);
    const unit = w.spec.unit;
    const source = unit === "hour" ? history.hour : history.day;
    const inRange = rowsIn(source, w.keys);
    const useLifetime = range === "all" && lifetime != null;
    const entries = useLifetime ? entriesFromTotals(lifetime) : inRange;
    const tally = tallyOf(entries);
    const totals = bucketTotals(inRange, w.keys);
    const elapsed = range === "all" ? trackedBuckets(w.firstKey, "day", at) ?? undefined : undefined;
    const summary = summarize(tally, totals, w.firstKey, elapsed);
    const comparison = w.prevKeys.length ? compare(tally, tallyOf(rowsIn(source, w.prevKeys))) : null;
    const models = modelRows(entries, lifetime ? lastSeenByModel(lifetime) : undefined);
    const endpoints = endpointRows(entries);
    const hasRetainedHistory = history.day.length > 0 || history.hour.length > 0;
    return { w, unit, history, inRange, tally, totals, summary, comparison, models, endpoints, at, hasRetainedHistory, useLifetime };
  }, [data, range, includeOpenCode, customRange]);

  const [serverChart, setServerChart] = useState<TokenChartData | null>(null);
  useEffect(() => {
    if (!data || typeof fetchTokenChart !== "function") return;
    let cancelled = false;
    void (async () => {
      try {
        const chart = await fetchTokenChart({
          range,
          groupBy,
          start: range === "custom" ? customRange.start : undefined,
          end: range === "custom" ? customRange.end : undefined,
          includeOpenCode,
        });
        if (!cancelled) setServerChart(chart);
      } catch {
        if (!cancelled) setServerChart(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [data, range, groupBy, customRange, includeOpenCode]);

  const grouped = useMemo(() => {
    if (!view) return null;
    if (
      serverChart &&
      serverChart.range === range &&
      serverChart.groupBy === groupBy &&
      (serverChart.includeOpenCode ?? true) === includeOpenCode
    ) {
      return { buckets: serverChart.buckets, series: serverChart.series };
    }
    return groupBuckets(view.inRange, view.w.keys, groupBy, { sparkName });
  }, [view, groupBy, sparkName, serverChart, range, includeOpenCode]);

  // Drill-down rows: an optional chart-bucket focus scopes the tables to that
  // bucket's retained rows, then the search text filters models/endpoints.
  const trimmedQuery = query.trim().toLowerCase();
  const visibleModels = useMemo(() => {
    if (!view) return [];
    const base = bucketKey
      ? modelRows(
          view.inRange.filter((r) => r.t === bucketKey),
          data?.lifetime ? lastSeenByModel(filterTokenSeries(data.lifetime, includeOpenCode)) : undefined
        )
      : view.models;
    return trimmedQuery
      ? base.filter((m) => m.modelId.toLowerCase().includes(trimmedQuery) || m.sparkIds.some((id) => sparkName(id).toLowerCase().includes(trimmedQuery)))
      : base;
  }, [view, bucketKey, data, includeOpenCode, trimmedQuery, sparkName]);
  const visibleEndpoints = useMemo(() => {
    if (!view) return [];
    const base = bucketKey ? endpointRows(view.inRange.filter((r) => r.t === bucketKey)) : view.endpoints;
    return trimmedQuery
      ? base.filter((e) => sparkName(e.sparkId).toLowerCase().includes(trimmedQuery) || e.models.some((m) => m.toLowerCase().includes(trimmedQuery)))
      : base;
  }, [view, bucketKey, trimmedQuery, sparkName]);
  const clearFilters = () => {
    setQuery("");
    setBucketKey(null);
  };
  const drillToModel = (modelId: string) => {
    setQuery(modelId);
    setGroupBy("model");
  };

  const insights = useMemo(
    () =>
      view
        ? buildInsights({
            spec: view.w.spec,
            summary: view.summary,
            comparison: view.comparison,
            models: view.models,
            endpoints: view.endpoints,
            totals: view.totals,
            firstKey: view.w.firstKey,
            sparkName,
            formatBucketTitle: (key, unit, offsetMin) => bucketTitle(key, unit, offsetMin, i18n.language, hourCycle),
            labels: tokenInsightLabels(t, view.w.spec, view.summary),
          })
        : [],
    [view, sparkName, t, i18n.language, hourCycle]
  );

  const copyCsv = async () => {
    if (!view) return;
    const text = buildCsv(view.inRange, sparkName);
    const n = view.inRange.length;
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else throw new Error("no clipboard");
      setCopyMsg({ ok: true, count: n });
    } catch {
      // Insecure origins block the async clipboard API; fall back to a hidden textarea.
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.className = "tk-sr";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        setCopyMsg(ok ? { ok: true, count: n } : { ok: false, count: n });
      } catch {
        setCopyMsg({ ok: false, count: n });
      }
    }
  };

  const spec = RANGES.find((r) => r.key === range) ?? RANGES[1];
  const rangeLabel = (key: RangeKey) => key === "24h" ? t("tokens.range24h") : key === "7d" ? t("tokens.range7d") : key === "14d" ? t("tokens.range14d") : key === "30d" ? t("tokens.range30d") : key === "custom" ? t("tokens.rangeCustom") : t("tokens.rangeAll");
  const period = range === "24h" ? t("tokens.period24h") : range === "7d" ? t("tokens.period7d") : range === "14d" ? t("tokens.period14d") : range === "30d" ? t("tokens.period30d") : range === "custom" ? t("tokens.periodCustom") : t("tokens.periodAll");
  const typeLabels: Record<string, string> = { generated: t("tokens.generated"), cached: t("tokens.cachedPrefill"), computed: t("tokens.computedPrefill"), unreported: t("tokens.unreportedPrompt") };
  const unitWord = spec.unit === "hour" ? t("tokens.hour") : t("tokens.day");
  const chartSubtitle = spec.unit === "hour" ? t("tokens.hourlySubtitle") : range === "all" ? t("tokens.allSubtitle") : t("tokens.dailySubtitle");
  const groups: { key: GroupBy; label: string }[] = [
    { key: "type", label: t("tokens.groupType") },
    { key: "model", label: t("tokens.groupModel") },
    { key: "spark", label: t("tokens.groupSpark") },
  ];

  const series: BarSeries[] = (grouped?.series ?? []).map((s, i) => ({
    id: s.id,
    label: maskSensitiveText(
      groupBy === "type" ? typeLabels[s.id] ?? s.label : s.id === OTHER_ID ? t("tokens.other") : groupBy === "spark" && isExternalTokenSource(s.id) ? `${s.label} · ${t("tokens.external")}` : s.label,
      hideSensitive
    ),
    color: groupBy === "type" ? TYPE_COLORS[s.id] : s.id === OTHER_ID ? "var(--color-faint)" : GROUP_COLORS[i % GROUP_COLORS.length],
  }));
  const buckets: BarBucket[] = (grouped?.buckets ?? []).map((b) => ({
    key: b.key,
    label: bucketLabel(b.key, spec.unit, undefined, i18n.language, hourCycle),
    title: bucketTitle(b.key, spec.unit, undefined, i18n.language, hourCycle),
    values: b.values,
  }));
  const eventMarkers = useEventMarkers();
  const chartMarkers = useMemo(
    () =>
      eventMarkers.map((ev) => ({
        key: spec.unit === "hour" ? hourKey(ev.ts) : dayKey(ev.ts),
        label: ev.message,
        kind: ev.kind,
        eventId: ev.id,
      })),
    [eventMarkers, spec.unit]
  );
  const openMarker = (marker: ChartMarker) => {
    const ev = eventMarkers.find((e) => e.id === marker.eventId);
    pushViewUrl("/activity", { q: ev?.sparkName ?? ev?.sparkId ?? "" });
  };

  const chartEmpty =
    range === "24h"
      ? t("tokens.emptyHourly")
      : t("tokens.empty");

  return (
    <div className="tk">
      <header className="page-head">
        <div>
          <h1>{t("tokens.title")}</h1>
          <p className="page-head__sub">{t("tokens.subtitle")}</p>
        </div>
        <div className="page-head__tools">
          {error && data ? <DataStatus kind="stale" title={error.message ?? undefined} /> : null}
          {openCodeAvailable ? (
            <label className="tk-toggle" title={t("tokens.includeOpenCodeHint")}>
              <input
                type="checkbox"
                role="switch"
                checked={includeOpenCode}
                onChange={(e) => toggleIncludeOpenCode(e.target.checked)}
              />
              <span className="tk-toggle__track" aria-hidden="true" />
              <span>{t("tokens.includeOpenCode")}</span>
            </label>
          ) : null}
          <label className="tk-search">
            <input
              type="search"
              value={query}
              placeholder={t("tokens.searchPlaceholder")}
              aria-label={t("tokens.searchLabel")}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <div className="seg" role="group" aria-label={t("tokens.rangeAria")}>
            {RANGES.map((r) => (
              <button key={r.key} type="button" className={r.key === range ? "is-on" : undefined} aria-pressed={r.key === range} onClick={() => { setRange(r.key); setBucketKey(null); }}>
                {rangeLabel(r.key)}
              </button>
            ))}
          </div>
          {range === "custom" ? (
            <CustomRangePicker
              value={customRange}
              onApply={(next) => {
                setCustomRange(next);
                try {
                  localStorage.setItem("foxdash.range.custom", JSON.stringify(next));
                } catch {
                  /* ignore */
                }
              }}
            />
          ) : null}
          <ClearMenu
            label={t("tokens.reset.label")}
            choices={tokenResetChoices}
            note={t("tokens.reset.note")}
            copy={{ cancel: t("clear.cancel"), delete: t("clear.delete"), deleting: t("clear.deleting"), irreversible: t("clear.irreversible"), nothing: t("clear.nothing"), deleted: (count) => t("clear.deleted", { count }), failed: t("clear.failed") }}
            onRun={async (id) => {
              const { removed } = await resetTokenTotals(id);
              refresh();
              return removed;
            }}
          />
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => {
              if (!view) return;
              downloadCsv(csvFilename(["foxdash", "tokens", range]), buildCsv(view.inRange, sparkName));
            }}
            disabled={!view || view.inRange.length === 0}
          >
            {t("tokens.downloadCsv")}
          </button>
          <button type="button" className="btn btn--ghost btn--sm" onClick={copyCsv} disabled={!view || view.inRange.length === 0}>
            {t("tokens.copyCsv")}
          </button>
          <CopyViewLinkButton />
          <span className={`tk-copymsg${copyMsg && !copyMsg.ok ? " is-err" : ""}`} role="status" aria-live="polite">
            {copyMsg ? copyMsg.ok ? t("tokens.copySuccess", { count: copyMsg.count }) : t("tokens.copyFailed") : null}
          </span>
        </div>
      </header>

      <ViewPresetBar
        kind="tokens"
        builtins={[
          { id: "builtin:by-model-30d", label: tShell("presets.byModel30d"), params: { range: "30d", groupBy: "model" } },
          { id: "builtin:by-spark", label: tShell("presets.bySpark"), params: { range: "7d", groupBy: "spark" } },
        ]}
        currentParams={{ range, groupBy, includeOpenCode, query }}
        onApply={(params) => {
          if (typeof params.range === "string" && RANGES.some((r) => r.key === params.range)) {
            setRange(params.range as RangeKey);
            setBucketKey(null);
          }
          if (params.groupBy === "type" || params.groupBy === "model" || params.groupBy === "spark") setGroupBy(params.groupBy);
          if (typeof params.includeOpenCode === "boolean") toggleIncludeOpenCode(params.includeOpenCode);
          if (typeof params.query === "string") setQuery(params.query);
        }}
      />

      {!data && !error ? <PanelState kind="loading" label={t("tokens.loading")} rows={3} /> : null}

      {error ? (
        <PanelState
          kind="error"
          message={data ? t("tokens.staleError", { error: error.message ?? t("tokens.loadError") }) : error.message ? `${t("tokens.loadError")}: ${error.message}` : t("tokens.loadError")}
          retryLabel={t("tokens.retry")}
          onRetry={refresh}
        />
      ) : null}

      {view ? (
        <>
          {view.summary.total > 0 ? <Tiles s={view.summary} cmp={view.comparison} spec={spec} /> : null}

          <div className="tk-grid">
            <section className="panel tk-card" aria-labelledby="tk-chart-title">
              <div className="tk-card__head">
                <div>
                  <h2 id="tk-chart-title" className="tk-card__title">
                    {t("tokens.chartTitle", { unit: unitWord })}
                  </h2>
                  <p className="tk-card__sub">
                    {chartSubtitle}
                  </p>
                </div>
                <div className="tk-card__tools">
                  <span className="eyebrow">{t("tokens.groupBy")}</span>
                  <div className="seg" role="group" aria-label={t("tokens.groupChartBy")}>
                    {groups.map((g) => (
                      <button key={g.key} type="button" className={g.key === groupBy ? "is-on" : undefined} aria-pressed={g.key === groupBy} onClick={() => setGroupBy(g.key)}>
                        {g.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              <StackedBarChart
                buckets={buckets}
                series={series}
                height={260}
                format={fmt}
                unit="tokens"
                empty={chartEmpty}
              totalLabel={t("tokens.table.total")}
                ariaLabel={t("tokens.chartAria", { unit: unitWord, period, group: groups.find((g) => g.key === groupBy)?.label })}
                onBucketClick={(b) => setBucketKey((prev) => (prev === b.key ? null : b.key))}
                markers={chartMarkers}
                onMarkerClick={openMarker}
              />
              <ul className="legend tk-legend">
                {series.map((s, i) => (
                  <li key={s.id} style={{ "--c": s.color } as CSSProperties}>
                    <span>{s.label}</span>
                    <em className="mono">{fmt(grouped?.series[i].total ?? 0)}</em>
                  </li>
                ))}
              </ul>
            </section>

            <section className="panel tk-card" aria-labelledby="tk-insights-title">
              <h2 id="tk-insights-title" className="tk-card__title">
                {t("tokens.insights")}
              </h2>
              {insights.length > 0 ? (
                <ul className="tk-insights">
                  {insights.map((t) => (
                    <li key={t}>{t}</li>
                  ))}
                </ul>
              ) : (
                <p className="tk-card__sub">{t("tokens.insightsEmpty", { period })}</p>
              )}
            </section>
          </div>

          {view.summary.total > 0 ? (
            <>
              {trimmedQuery || bucketKey ? (
                <div className="tk-filters" role="status">
                  {bucketKey ? <span>{t("tokens.bucketFocus", { bucket: bucketTitle(bucketKey, spec.unit, undefined, i18n.language, hourCycle) })}</span> : null}
                  {trimmedQuery ? <span>{t("tokens.queryFocus", { query: query.trim() })}</span> : null}
                  <button type="button" className="btn btn--sm btn--ghost" onClick={clearFilters}>
                    {t("tokens.clearFilters")}
                  </button>
                </div>
              ) : null}
              <section className="panel tk-card" aria-labelledby="tk-models-title">
                <div className="tk-card__head">
                  <div>
                    <h2 id="tk-models-title" className="tk-card__title">
                      {t("tokens.byModel")}
                    </h2>
                    <p className="tk-card__sub">
                      {t("tokens.modelsSummary", { count: visibleModels.length, period })}
                    </p>
                  </div>
                </div>
                <ModelTable rows={visibleModels} sparkName={sparkName} nowMs={view.at} onSelectModel={drillToModel} />
                {visibleModels.length === 0 ? <p className="tk-card__sub">{t("tokens.noMatches")}</p> : null}
              </section>

              <section className="panel tk-card" aria-labelledby="tk-eps-title">
                <div className="tk-card__head">
                  <div>
                    <h2 id="tk-eps-title" className="tk-card__title">
                      {t("tokens.byEndpoint")}
                    </h2>
                    <p className="tk-card__sub">{t("tokens.endpointSummary")}</p>
                  </div>
                </div>
                <EndpointTable rows={visibleEndpoints} sparkName={sparkName} knownSpark={knownSpark} onSelectSpark={onSelectSpark} onSelectModel={drillToModel} />
                {visibleEndpoints.length === 0 ? <p className="tk-card__sub">{t("tokens.noMatches")}</p> : null}
              </section>
            </>
          ) : (
            <PanelState
              kind="empty"
              title={t("tokens.noTraffic", { period })}
              message={view.hasRetainedHistory ? t("tokens.tryLonger") : t("tokens.historyBuilds")}
            />
          )}

          <LlmRequestsPanel />

          <section className="panel tk-card tk-about" aria-labelledby="tk-about-title">
            <h2 id="tk-about-title" className="tk-card__title">
              {t("tokens.about")}
            </h2>
            <ul>
              <li>
                {t("tokens.aboutBuckets")}
                {view.history.firstDay ? (
                  <>
                    {" "}
                    {t("tokens.trackingBegan", { date: view.history.firstDay })}
                  </>
                ) : null}
              </li>
              <li>{t("tokens.aboutRestart")}</li>
              <li>
                {t("tokens.retention", { hours: data?.history.retention.hours ?? 72, days: data?.history.retention.days ?? 35 })}
              </li>
              <li>
                {data?.lifetime ? t("tokens.aboutLifetime") : t("tokens.aboutLifetimeFallback")}
              </li>
              <li>
                {t("tokens.accounting")}
              </li>
              {view.w.prevKeys.length === 0 && spec.count != null ? <li>{t("tokens.previousIncomplete")}</li> : null}
            </ul>
          </section>
        </>
      ) : null}
    </div>
  );
}

function tokenInsightLabels(t: ReturnType<typeof useTranslation>["t"], spec: (typeof RANGES)[number], summary: Summary): TokenInsightLabels {
  const unit = spec.unit === "hour" ? t("tokens.hour") : t("tokens.day");
  const period = spec.key === "all" ? t("tokens.retainedHistory") : rangePhrase(t, spec.key);
  const ratio = summary.genPerPrompt ?? 0;
  const shape = ratio < 0.1 ? t("tokens.shapeVeryInput") : ratio < 0.5 ? t("tokens.shapeInput") : ratio <= 1.5 ? t("tokens.shapeBalanced") : t("tokens.shapeOutput");
  return {
    busiest: (v) => t("tokens.insightBusiest", { ...v, unit, period }), cacheUnmeasured: (v) => t("tokens.insightCacheUnmeasured", v), cacheUnavailable: () => t("tokens.insightCacheUnavailable"), cachePartial: (v) => t("tokens.insightCachePartial", v), cacheSaved: (v) => t("tokens.insightCacheSaved", v), cacheNone: () => t("tokens.insightCacheNone"),
    onlyModel: (v) => t("tokens.insightOnlyModel", v), dominantModel: (v) => t("tokens.insightDominantModel", v), spreadModels: (v) => t("tokens.insightSpreadModels", v), workload: (v) => t("tokens.insightWorkload", { ...v, shape }), idle: (v) => t("tokens.insightIdle", { ...v, unit, period }), topSpark: (v) => t("tokens.insightTopSpark", v), flat: (v) => t("tokens.insightFlat", { ...v, period }), changed: (v) => t("tokens.insightChanged", { ...v, direction: v.direction === "up" ? t("tokens.up") : t("tokens.down"), period }),
  };
}

function Delta({ value, suffix }: { value: number | null | undefined; suffix: string }) {
  const { t } = useTranslation("statistics");
  if (value == null || !Number.isFinite(value)) return null;
  const flat = Math.abs(value) < 0.005;
  return (
    <span className={`tk-delta ${flat ? "" : value > 0 ? "is-up" : "is-down"}`}>
      <span aria-hidden="true">{flat ? "→" : value > 0 ? "▲" : "▼"}</span> {flat ? t("tokens.flat") : fmtPct(Math.abs(value))} {suffix}
    </span>
  );
}

function Tile({ label, value, unit, sub, delta, title }: { label: string; value: string; unit?: string; sub?: string; delta?: React.ReactNode; title?: string }) {
  return (
    <div className="tk-tile" title={title}>
      <span className="eyebrow">{label}</span>
      <div className="big-num">
        {value}
        {unit ? <small>{unit}</small> : null}
      </div>
      {sub ? <p className="tk-tile__sub">{sub}</p> : null}
      {delta}
    </div>
  );
}

function Tiles({ s, cmp, spec }: { s: Summary; cmp: Comparison | null; spec: (typeof RANGES)[number] }) {
  const { t, i18n } = useTranslation("statistics");
  const hourCycle = resolveHourCycle(useHourCyclePreference(), i18n.language);
  const per = spec.unit === "hour" ? t("tokens.hour") : t("tokens.day");
  const period = rangePhrase(t, spec.key);
  const count = spec.count ?? 0;
  const unit = spec.unit === "hour" ? t("tokens.hour", { count }) : t("tokens.day", { count });
  const previousPeriod = spec.count == null ? t("tokens.periodAll") : i18n.language.startsWith("zh") ? `${count}${unit}` : `${count} ${unit}`;
  const prevWord = t("tokens.previousPeriod", { period: previousPeriod });
  const ratio = s.genPerPrompt != null && s.generated > 0 ? s.prompt / s.generated : null;
  return (
    <section className="tk-tiles" aria-label={t("tokens.summaryFor", { period })}>
      <Tile label={t("tokens.totalTokens")} value={fmt(s.total)} sub={t("tokens.generatedPlusPrompt")} title={s.total.toLocaleString()} delta={<Delta value={cmp?.total} suffix={prevWord} />} />
      <Tile
        label={t("tokens.generated")}
        value={fmt(s.generated)}
        sub={s.total > 0 ? t("tokens.shareOfAll", { share: fmtPct(s.generated / s.total) }) : undefined}
        title={s.generated.toLocaleString()}
        delta={<Delta value={cmp?.generated} suffix={prevWord} />}
      />
      <Tile
        label={t("tokens.promptInput")}
        value={fmt(s.prompt)}
        sub={
          s.prompt <= 0
            ? t("tokens.noPromptData")
            : s.unreported > 0
              ? t("tokens.promptBreakdownUnreported", { computed: fmt(s.computed), cached: fmt(s.cached), unreported: fmt(s.unreported) })
              : t("tokens.promptBreakdown", { computed: fmt(s.computed), cached: fmt(s.cached) })
        }
        title={s.prompt.toLocaleString()}
        delta={<Delta value={cmp?.prompt} suffix={prevWord} />}
      />
      <Tile
        label={t("tokens.cacheHitRate")}
        value={s.cacheRate == null ? "—" : fmtPct(s.cacheRate)}
        sub={
          s.prompt <= 0
            ? t("tokens.needsPrompt")
            : s.cacheReported === false
              ? t("tokens.noCacheHits")
              : s.unreported > 0
                ? t("tokens.cacheMeasured", { measured: fmt(s.prompt - s.unreported), prompt: fmt(s.prompt) })
                : s.cached > 0
                ? t("tokens.cacheSaved", { cached: fmt(s.cached) })
                : t("tokens.cacheSavedNone")
        }
        delta={cmp?.cachePoints != null ? <span className={`tk-delta ${Math.abs(cmp.cachePoints) < 0.5 ? "" : cmp.cachePoints > 0 ? "is-up" : "is-down"}`}>{cmp.cachePoints >= 0 ? "+" : "−"}{Math.abs(cmp.cachePoints).toFixed(1)} {t("tokens.points")} {prevWord}</span> : null}
      />
      <Tile
        label={t("tokens.outputInput")}
        value={ratio == null ? "—" : `1 : ${ratio >= 10 ? Math.round(ratio) : ratio.toFixed(1)}`}
        sub={ratio == null ? t("tokens.needsGeneratedPrompt") : t("tokens.promptPerGenerated", { value: ratio >= 10 ? Math.round(ratio) : ratio.toFixed(1) })}
      />
      <Tile
        label={t("tokens.averagePer", { unit: per })}
        value={fmt(Math.round(s.avgPerBucket))}
        unit={`/ ${per}`}
        sub={t("tokens.trackedOver", { count: s.elapsed, unit: spec.unit === "hour" ? t("tokens.hour", { count: s.elapsed }) : t("tokens.day", { count: s.elapsed }) })}
      />
      <Tile
        label={t("tokens.busiest", { unit: per })}
        value={s.busiest ? fmt(s.busiest.total) : "—"}
        sub={s.busiest ? bucketTitle(s.busiest.key, spec.unit, undefined, i18n.language, hourCycle).replace(/(?: \((?:UTC|local)\)|（(?:UTC|本地时间)）)$/, "") : t("tokens.noTrafficYet")}
        title={s.busiest ? s.busiest.total.toLocaleString() : undefined}
      />
    </section>
  );
}

function rangePhrase(t: ReturnType<typeof useTranslation>["t"], key: RangeKey): string {
  return key === "24h" ? t("tokens.period24h") : key === "7d" ? t("tokens.period7d") : key === "14d" ? t("tokens.period14d") : key === "30d" ? t("tokens.period30d") : t("tokens.periodAll");
}
