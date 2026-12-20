import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useTokenUsage } from "../../api/sharedQueries";
import { ViewPresetBar } from "../shell/ViewPresetBar";
import { CopyViewLinkButton } from "../shell/CopyViewLinkButton";
import { CustomRangePicker, isoDaysAgo, todayIso } from "../shell/CustomRangePicker";
import { onViewParamsChange, readViewParam, writeViewParams } from "../../shared/urlState";
import { pushViewUrl } from "../../shared/urlState";
import { useEventMarkers } from "../../hooks/useEventMarkers";
import type { ChartMarker } from "../ui/chartScale";
import { RANGE_STORAGE_KEYS, readStoredRange, storeRange } from "../../api/preferencesSync";
import { fetchModelPrices, fetchModelPricesRefresh } from "../../api/costClient";
import type { ModelPrice } from "../../api/costTypes";
import type { TokenHistory, TokenHistoryRow } from "../../api/types";
import { formatTokensCompact } from "../../shared/tokenFormat";
import { formatSince } from "../../shared/formatSince";
import { resolveHourCycle, useHourCyclePreference } from "../../shared/dateFormat";
import { StackedBarChart, type BarBucket, type BarSeries } from "../ui/StackedBarChart";
import { DataStatus } from "../ui/DataStatus";
import { PanelState } from "../ui/PanelState";
import { csvFilename, downloadCsv } from "../../shared/download";
import {
  RANGES,
  bucketLabel,
  bucketTitle,
  entriesFromTotals,
  rowsIn,
  tallyOf,
  trackedBuckets,
  windowFor,
  type Entry,
  type RangeKey,
  type Tally,
  dayKey,
  hourKey,} from "../TokensPage/tokenStats";
import {
  PROVIDER_PRESETS,
  cheapestIndex,
  blendedPerMillion,
  monthlyProjection,
  buildCostCsv,
  costBuckets,
  costOf,
  filterModels,
  fmtMoney,
  priceLabel,
  type ProviderPresetId,
} from "./costStats";
import "../../styles/tokens.css";
import "../../styles/cost.css";

const fmt = formatTokensCompact;
const MODEL_KEY = "foxdash.cost.model";
const MODELS_KEY = "foxdash.cost.models";
const MAX_MODELS = 4;

function readInitialModelIds(): string[] {
  try {
    const fromUrl = readViewParam("models");
    if (fromUrl) {
      const ids = fromUrl.split(",").map((x) => x.trim()).filter(Boolean).slice(0, MAX_MODELS);
      if (ids.length > 0) return [...new Set(ids)];
    }
    const raw = localStorage.getItem(MODELS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const ids = parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
        if (ids.length > 0) return [...new Set(ids)].slice(0, MAX_MODELS);
      }
    }
    const legacy = localStorage.getItem(MODEL_KEY);
    return legacy ? [legacy] : [];
  } catch {
    return [];
  }
}

interface Usage {
  history: TokenHistory;
  /** Lifetime totals per model; null when that endpoint failed (All time then falls back to retained days). */
  lifetime: Entry[] | null;
}

interface Prices {
  models: ModelPrice[];
  at: number | null;
  stale: boolean;
  source: string | null;
  refreshEnabled: boolean;
}

export function CostPage() {
  const { t, i18n } = useTranslation("statistics");
  const hourCycle = resolveHourCycle(useHourCyclePreference(), i18n.language);
  const { t: tShell } = useTranslation("shell");
  const [range, setRangeState] = useState<RangeKey>(() => {
    const fromUrl = readViewParam("range");
    return fromUrl && RANGES.some((r) => r.key === fromUrl)
      ? (fromUrl as RangeKey)
      : readStoredRange(RANGE_STORAGE_KEYS.rangeCost, RANGES.map((r) => r.key), "7d");
  });
  const setRange = (next: RangeKey) => {
    setRangeState(next);
    storeRange(RANGE_STORAGE_KEYS.rangeCost, next);
  };

  const [prices, setPrices] = useState<Prices | null>(null);
  const [pricesError, setPricesError] = useState<string | null>(null);
  const [refreshingPrices, setRefreshingPrices] = useState(false);

  const [modelIds, setModelIds] = useState<string[]>(readInitialModelIds);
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

  // Usage comes from the shared token-usage query (also polled by Token totals):
  // one fetch/poller, last data kept visible while a refresh fails.
  const { data: usageData, error: usageError, refresh: refreshUsage } = useTokenUsage();
  const usage: Usage | null = useMemo(
    () =>
      usageData
        ? { history: usageData.history, lifetime: usageData.lifetime ? entriesFromTotals(usageData.lifetime) : null }
        : null,
    [usageData]
  );
  const error = usageError ? (usageError.message ?? t("cost.usageLoadFailed")) : null;

  // Prices load once (and on retry) so a slow or dead price source
  // never holds the usage view hostage.

  const applyPrices = useCallback((res: Awaited<ReturnType<typeof fetchModelPrices>>) => {
    setPrices({
      models: res.models ?? [],
      at: res.fetchedAt ?? null,
      stale: res.stale ?? false,
      source: res.source ?? null,
      refreshEnabled: res.refreshEnabled !== false,
    });
    setPricesError(null);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchModelPrices()
      .then((res) => {
        if (!cancelled) applyPrices(res);
      })
      .catch((e: unknown) => {
        if (!cancelled) setPricesError(e instanceof Error ? e.message : t("cost.catalogLoadFailed"));
      });
    return () => {
      cancelled = true;
    };
  }, [t, applyPrices]);

  const reloadPrices = useCallback(() => {
    fetchModelPrices()
      .then((res) => applyPrices(res))
      .catch((e: unknown) => {
        setPricesError(e instanceof Error ? e.message : t("cost.catalogLoadFailed"));
      });
  }, [applyPrices, t]);

  const retryAll = useCallback(() => {
    refreshUsage();
    reloadPrices();
  }, [refreshUsage, reloadPrices]);

  const refreshPrices = useCallback(() => {
    if (refreshingPrices) return;
    setRefreshingPrices(true);
    setPricesError(null);
    fetchModelPricesRefresh()
      .then((res) => applyPrices(res))
      .catch((e: unknown) => {
        // Keep the last loaded catalog visible; only report that the refresh failed.
        setPricesError(e instanceof Error ? e.message : t("cost.catalogLoadFailed"));
      })
      .finally(() => setRefreshingPrices(false));
  }, [refreshingPrices, applyPrices, t]);

  useEffect(() => {
    writeViewParams({
      range,
      models: modelIds.length > 0 ? modelIds.join(",") : null,
      customStart: range === "custom" ? customRange.start : null,
      customEnd: range === "custom" ? customRange.end : null,
    });
  }, [range, modelIds, customRange]);

  useEffect(
    () =>
      onViewParamsChange(() => {
        const r = readViewParam("range");
        if (r && RANGES.some((x) => x.key === r)) setRangeState(r as RangeKey);
        const m = readViewParam("models");
        const cs = readViewParam("customStart");
        const ce = readViewParam("customEnd");
        if (cs && ce) setCustomRange({ start: cs, end: ce });
        if (m != null) {
          const ids = m.split(",").map((x) => x.trim()).filter(Boolean).slice(0, MAX_MODELS);
          setModelIds([...new Set(ids)]);
        }
      }),
    []
  );

  const persistModelIds = useCallback((ids: string[]) => {
    try {
      localStorage.setItem(MODELS_KEY, JSON.stringify(ids));
      if (ids[0]) localStorage.setItem(MODEL_KEY, ids[0]);
      else localStorage.removeItem(MODEL_KEY);
    } catch {
      /* private mode: the picks just do not survive a reload */
    }
  }, []);

  const toggleModel = useCallback(
    (id: string) => {
      setModelIds((prev) => {
        const next = prev.includes(id) ? prev.filter((x) => x !== id) : prev.length >= MAX_MODELS ? prev : [...prev, id];
        persistModelIds(next);
        return next;
      });
    },
    [persistModelIds]
  );

  const removeModel = useCallback(
    (id: string) => {
      setModelIds((prev) => {
        const next = prev.filter((x) => x !== id);
        persistModelIds(next);
        return next;
      });
    },
    [persistModelIds]
  );

  const selectedPrices = useMemo(() => {
    const byId = new Map((prices?.models ?? []).map((m) => [m.id, m]));
    const out: ModelPrice[] = [];
    for (const id of modelIds) {
      const found = byId.get(id);
      if (found && !out.some((m) => m.id === found.id)) out.push(found);
      if (out.length >= MAX_MODELS) break;
    }
    return out;
  }, [prices, modelIds]);
  const price = selectedPrices[0] ?? null;

  const base = useMemo(() => {
    if (!usage) return null;
    const { history, lifetime } = usage;
    const at = Date.now();
    const w = windowFor(range, history, at, range === "custom" ? { startKey: customRange.start, endKey: customRange.end } : undefined);
    const inRange: TokenHistoryRow[] = rowsIn(w.spec.unit === "hour" ? history.hour : history.day, w.keys);
    const useLifetime = range === "all" && lifetime != null;
    const priced: readonly Entry[] = useLifetime ? lifetime : inRange;
    // Days the average is spread over: the range length, or — All time — every
    // day tracking has recorded (the Token totals rule), not a fixed 30.
    const days =
      w.spec.count ?? (useLifetime ? trackedBuckets(w.firstKey, "day", at) ?? w.keys.length : w.keys.length);
    return { w, inRange, days, priced, tally: tallyOf(priced), useLifetime };
  }, [usage, range, customRange]);

  const view = useMemo(() => {
    if (!base || !price) return null;
    return {
      ...base,
      cost: costOf(base.priced, price),
      buckets: costBuckets(base.inRange, base.w.keys, price),
    };
  }, [base, price]);

  const comparisons = useMemo(
    () =>
      base
        ? selectedPrices.map((p) => ({ price: p, cost: costOf(base.priced, p) }))
        : [],
    [base, selectedPrices]
  );
  const cheapestIdx = useMemo(() => cheapestIndex(comparisons.map((c) => c.cost.totalCost)), [comparisons]);

  const spec = RANGES.find((r) => r.key === range) ?? RANGES[1];
  const unitWord = costUnit(t, spec.unit);
  const rangePhrase = costRangePhrase(t, spec.key);

  const series: BarSeries[] = [
    { id: "input", label: t("cost.input"), color: "var(--color-accent)" },
    { id: "output", label: t("cost.output"), color: "var(--color-violet)" },
  ];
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

  const chartBuckets: BarBucket[] = (view?.buckets ?? []).map((b) => ({
    key: b.key,
    label: bucketLabel(b.key, spec.unit, undefined, i18n.language, hourCycle),
    title: bucketTitle(b.key, spec.unit, undefined, i18n.language, hourCycle),
    values: { input: b.input, output: b.output },
  }));

  return (
    <div className="tk cp">
      <header className="page-head">
        <div>
          <h1>{t("cost.title")}</h1>
          <p className="page-head__sub">
            {t("cost.subtitle")}
          </p>
        </div>
        <div className="page-head__tools">
          {error && usage ? <DataStatus kind="stale" title={error} /> : null}
          {prices?.stale ? <DataStatus kind="partial" title={t("cost.catalogStale")} /> : null}
          <button
            type="button"
            className="btn btn--sm"
            disabled={refreshingPrices || prices?.refreshEnabled === false}
            title={prices?.refreshEnabled === false ? t("cost.catalogRefreshDisabled") : undefined}
            onClick={() => void refreshPrices()}
          >
            {refreshingPrices ? t("cost.refreshingPrices") : t("cost.refreshPrices")}
          </button>
          <button
            type="button"
            className="btn btn--sm"
            disabled={!view || !price || view.inRange.length === 0}
            onClick={() => {
              if (!view || !price) return;
              downloadCsv(csvFilename(["foxdash", "cost", price.id, range]), buildCostCsv(view.inRange, view.w.keys, price));
            }}
          >
            {t("cost.downloadCsv")}
          </button>
          <CopyViewLinkButton />
        </div>
      </header>

      <ViewPresetBar
        kind="cost"
        builtins={[{ id: "builtin:last30d", label: tShell("presets.last30d"), params: { range: "30d" } }]}
        currentParams={{ range, models: [...modelIds] }}
        onApply={(params) => {
          if (typeof params.range === "string" && RANGES.some((r) => r.key === params.range)) setRange(params.range as RangeKey);
          if (Array.isArray(params.models)) {
            const ids = params.models.filter((x): x is string => typeof x === "string").slice(0, MAX_MODELS);
            setModelIds(ids);
            persistModelIds(ids);
          }
        }}
      />

      {error ? (
        <PanelState
          kind="error"
          message={usage ? t("cost.staleError", { error }) : t("cost.loadError", { error })}
          retryLabel={t("cost.retry")}
          onRetry={refreshUsage}
        />
      ) : null}

      {pricesError && prices ? (
        <PanelState
          kind="error"
          message={t("cost.catalogRefreshFailed", { error: pricesError })}
          retryLabel={t("cost.retry")}
          retryDisabled={refreshingPrices || prices.refreshEnabled === false}
          onRetry={() => void refreshPrices()}
        />
      ) : null}

      <section className="panel tk-card" aria-labelledby="cp-pick-title">
        <div className="tk-card__head">
          <div>
            <h2 id="cp-pick-title" className="tk-card__title">
              {t("cost.pricedAs")}
            </h2>
            {price ? <PriceLine price={price} /> : <p className="tk-card__sub">{t("cost.chooseModel")}</p>}
            {selectedPrices.length > 1 ? (
              <p className="cp-selected">
                {selectedPrices.map((p) => (
                  <span key={p.id} className="cp-chip">
                    <span className="mono">{p.id}</span>
                    <button
                      type="button"
                      className="cp-chip__x"
                      aria-label={t("cost.removeModel", { model: p.id })}
                      title={t("cost.removeModel", { model: p.id })}
                      onClick={() => removeModel(p.id)}
                    >
                      {"\u00d7"}
                    </button>
                  </span>
                ))}
              </p>
            ) : null}
            {selectedPrices.length >= MAX_MODELS ? <p className="tk-card__sub">{t("cost.maxModels")}</p> : null}
          </div>
          <ModelPicker models={prices?.models ?? []} selectedIds={modelIds} onToggle={toggleModel} maxSelected={MAX_MODELS} />
        </div>
      </section>

      {view && price ? (
        <>
          <CostTiles cost={view.cost} tally={view.tally} range={spec} days={view.days} />

          {comparisons.length > 1 && view ? (
            <section className="panel tk-card" aria-labelledby="cp-compare-title">
              <div className="tk-card__head">
                <div>
                  <h2 id="cp-compare-title" className="tk-card__title">
                    {t("cost.compareTitle")}
                  </h2>
                  <p className="tk-card__sub">{t("cost.chartSummary", { range: rangePhrase, model: price.id })}</p>
                </div>
              </div>
              <div className="tk-scroll">
                <table className="tk-table">
                  <thead>
                    <tr>
                      <th scope="col">{t("cost.pricedAs")}</th>
                      <th scope="col" className="is-num">{t("cost.compareBlended")}</th>
                      <th scope="col" className="is-num">{t("cost.compareTotal")}</th>
                      <th scope="col" className="is-num">{t("cost.compareCacheSavings")}</th>
                      <th scope="col" className="is-num">{t("cost.compareMonthly")}</th>
                      <th scope="col" className="is-num">{t("cost.compareDelta")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {comparisons.map((c, i) => {
                      const blended = blendedPerMillion(c.cost.totalCost, view.tally.total);
                      const monthly = monthlyProjection(c.cost.totalCost, view.days);
                      const delta = cheapestIdx >= 0 ? c.cost.totalCost - comparisons[cheapestIdx].cost.totalCost : 0;
                      return (
                        <tr key={c.price.id} className={i === cheapestIdx ? "is-cheapest" : undefined}>
                          <td>
                            <span className="mono">{c.price.id}</span>{" "}
                            {i === cheapestIdx ? <span className="tag tag--good">{t("cost.cheapest")}</span> : null}
                          </td>
                          <td className="is-num mono">{blended == null ? "\u2014" : `${fmtMoney(blended)}${t("cost.perMillionTokens")}`}</td>
                          <td className="is-num mono">{fmtMoney(c.cost.totalCost)}</td>
                          <td className="is-num mono">{fmtMoney(c.cost.cacheSavings)}</td>
                          <td className="is-num mono">{monthly == null ? "\u2014" : fmtMoney(monthly)}</td>
                          <td className="is-num mono">{i === cheapestIdx ? "\u2014" : `+${fmtMoney(delta)}`}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}

          <section className="panel tk-card" aria-labelledby="cp-chart-title">
            <div className="tk-card__head">
              <div>
                <h2 id="cp-chart-title" className="tk-card__title">
                  {t("cost.perUnit", { unit: unitWord })}
                </h2>
                <p className="tk-card__sub">
                  {t("cost.chartSummary", { range: rangePhrase, model: price.id })}
                  {view.useLifetime ? t("cost.retainedBuckets") : ""}
                </p>
              </div>
              <div className="tk-card__tools">
                <div className="seg" role="group" aria-label={t("cost.rangeAria")}>
                  {RANGES.map((r) => (
                    <button
                      key={r.key}
                      type="button"
                      className={r.key === range ? "is-on" : undefined}
                      aria-pressed={r.key === range}
                      onClick={() => setRange(r.key)}
                    >
                      {r.key === "custom" ? tShell("views.customRange") : r.label}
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
              </div>
            </div>
            <StackedBarChart
              buckets={chartBuckets}
              series={series}
              height={240}
              format={fmtMoney}
              unit="spent"
              empty={t("cost.emptyChart")}
              totalLabel={t("cost.total")}
              ariaLabel={t("cost.chartAria", { unit: unitWord, model: price.id })}
              markers={chartMarkers}
              onMarkerClick={openMarker}
            />
            <ul className="legend tk-legend">
              {series.map((s) => (
                <li key={s.id} style={{ "--c": s.color } as React.CSSProperties}>
                  <span>{s.label}</span>
                  <em className="mono">{fmtMoney(s.id === "input" ? view.cost.inputCost : view.cost.outputCost)}</em>
                </li>
              ))}
            </ul>
          </section>

          <section className="panel tk-card tk-about" aria-labelledby="cp-about-title">
            <h2 id="cp-about-title" className="tk-card__title">
              {t("cost.howPriced")}
            </h2>
            <ul>
              <li>
                {t("cost.computedRate", { input: fmtMoney(price.inputCostPerToken * 1_000_000), output: fmtMoney(price.outputCostPerToken * 1_000_000)})}
              </li>
              <li>
                {price.cacheReadCostPerToken != null
                  ? t("cost.cachedRate", { rate: fmtMoney(price.cacheReadCostPerToken * 1_000_000), savings: fmtMoney(view.cost.cacheSavings), range: rangePhrase })
                  : t("cost.noCachedRate")}
              </li>
              <li>
                {t("cost.catalogPrefix")} {" "}
                <a
                  href="https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json"
                  target="_blank"
                  rel="noreferrer"
                >
                  {t("cost.catalogLink")}
                </a>
                {t("cost.catalogSuffix", { fetched: prices?.at ? t("cost.catalogFetched", { date: new Date(prices.at).toLocaleString() }) : "", stale: prices?.stale ? t("cost.catalogStale") : "" })}
                {prices?.at ? ` ${t("cost.catalogAge", { age: formatSince(prices.at) ?? "" })}` : ""}
              </li>
              {prices && prices.models.length > 0 ? (
                <li>
                  {t("cost.catalogCoverage", {
                    count: prices.models.length,
                    providers: catalogProviderSummary(prices.models, t),
                  })}
                </li>
              ) : null}
              {prices?.refreshEnabled === false ? <li>{t("cost.catalogRefreshDisabled")}</li> : null}
              <li>{t("cost.catalogCoverageHint")}</li>
              <li>{t("cost.tokenCounters")}</li>
            </ul>
          </section>
        </>
      ) : usage ? (
        pricesError ? (
          <PanelState
            kind="error"
            message={
              <>
                <b>{t("cost.catalogError")}</b> {pricesError}
              </>
            }
            retryLabel={t("cost.retry")}
            onRetry={retryAll}
          />
        ) : prices && prices.models.length === 0 ? (
          <PanelState
            kind="empty"
            title={t("cost.noPriceData")}
            message={t("cost.noPriceDataHelp")}
            action={
              <button type="button" className="btn btn--sm" onClick={retryAll}>
                {t("cost.retry")}
              </button>
            }
          />
        ) : prices ? (
          <PanelState kind="empty" message={t("cost.chooseModel")} />
        ) : (
          <PanelState kind="loading" label={t("cost.loadingPrices")} rows={2} />
        )
      ) : (
        <PanelState kind="loading" label={t("cost.loading")} rows={3} />
      )}
    </div>
  );
}

function PriceLine({ price }: { price: ModelPrice }) {
  const { t } = useTranslation("statistics");
  const ctx = [price.provider, price.maxInputTokens ? t("cost.context", { count: Math.round(price.maxInputTokens / 1000).toLocaleString("en-US") }) : null].filter(
    Boolean
  );
  return (
    <p className="tk-card__sub">
      <span className="mono">{price.id}</span>
      {ctx.length ? ` · ${ctx.join(" · ")}` : ""} · {priceLabel(price)}
    </p>
  );
}

function CostTiles({
  cost,
  tally,
  range,
  days,
}: {
  cost: { inputCost: number; outputCost: number; cacheSavings: number; totalCost: number };
  tally: Tally;
  range: (typeof RANGES)[number];
  /** Buckets the per-day average is spread over (All time: every tracked day). */
  days: number;
}) {
  const { t } = useTranslation("statistics");
  const per = costUnit(t, range.unit);
  const rangePhrase = costRangePhrase(t, range.key);
  const blended = blendedPerMillion(cost.totalCost, tally.total);
  const outputShare = cost.totalCost > 0 ? cost.outputCost / cost.totalCost : 0;
  // The engine published no cached-prompt counter: the cached share is unknown, not
  // zero. Saying "0 of them cached" would read as a measured cache miss and hide that
  // every prompt token is priced at the full input rate, which overstates the bill.
  const cacheUnknown = tally.cacheReported === false;
  return (
    <section className="tk-tiles" aria-label={t("cost.summaryAria", { range: rangePhrase })}>
      <Tile label={t("cost.totalCost")} value={fmtMoney(cost.totalCost)} sub={t("cost.forRange", { range: rangePhrase })} title={cost.totalCost.toFixed(6)} />
      <Tile
        label={t("cost.input")}
        value={fmtMoney(cost.inputCost)}
        sub={
          cacheUnknown
            ? t("cost.cacheUnknown", { prompt: fmt(tally.prompt) })
            : t("cost.cacheKnown", { prompt: fmt(tally.prompt), cached: fmt(tally.cached) })
        }
        title={cost.inputCost.toFixed(6)}
      />
      <Tile
        label={t("cost.output")}
        value={fmtMoney(cost.outputCost)}
        sub={t("cost.outputSub", { tokens: fmt(tally.generated), share: (outputShare * 100).toFixed(0) })}
        title={cost.outputCost.toFixed(6)}
      />
      <Tile
        label={t("cost.cacheSavings")}
        value={cost.cacheSavings > 0 ? fmtMoney(cost.cacheSavings) : "—"}
        sub={
          cost.cacheSavings > 0
            ? t("cost.cacheSavingsSub")
            : cacheUnknown
              ? t("cost.cacheUnknownShort")
              : t("cost.noCacheDiscount")
        }
      />
      <Tile
        label={t("cost.average", { unit: per })}
        value={fmtMoney(cost.totalCost / Math.max(1, days))}
        unit={t("cost.perUnitSuffix", { unit: per })}
        sub={t("cost.averageSub", { days, unit: per, tracked: range.count == null ? t("cost.tracked") : "" })}
      />
      <Tile
        label={t("cost.blendedRate")}
        value={blended == null ? "—" : `$${blended.toFixed(2)}`}
        unit={t("cost.perMillionTokens")}
        sub={t("cost.tokensPriced", { tokens: fmt(tally.total) })}
      />
    </section>
  );
}

function catalogProviderSummary(
  models: ModelPrice[],
  t: ReturnType<typeof useTranslation>["t"]
): string {
  const names = new Set<string>();
  for (const model of models) {
    if (!model.provider) continue;
    const id = model.provider.toLowerCase();
    names.add(
      id === "deepseek" ? t("cost.providerDeepSeek")
        : id === "dashscope" || id === "qwen" ? t("cost.providerQwen")
          : id === "anthropic" ? t("cost.providerAnthropic")
            : id === "openai" ? t("cost.providerOpenAI")
              : id === "opencode_go" || id === "opencode" ? t("cost.providerOpenCode")
                : model.provider
    );
  }
  const sorted = [...names].sort((a, b) => a.localeCompare(b));
  const visible = sorted.slice(0, 8);
  if (sorted.length > visible.length) {
    visible.push(t("cost.catalogMoreProviders", { count: sorted.length - visible.length }));
  }
  return visible.join(", ");
}

function costRangePhrase(t: ReturnType<typeof useTranslation>["t"], range: RangeKey) {
  if (range === "24h") return t("cost.period24h");
  if (range === "7d") return t("cost.period7d");
  if (range === "14d") return t("cost.period14d");
  if (range === "30d") return t("cost.period30d");
  if (range === "custom") return t("cost.periodCustom");
  return t("cost.periodAll");
}

function costUnit(t: ReturnType<typeof useTranslation>["t"], unit: "hour" | "day") {
  return unit === "hour" ? t("cost.hour") : t("cost.day");
}

function Tile({ label, value, unit, sub, title }: { label: string; value: string; unit?: string; sub?: string; title?: string }) {
  return (
    <div className="tk-tile" title={title}>
      <span className="eyebrow">{label}</span>
      <div className="big-num">
        {value}
        {unit ? <small>{unit}</small> : null}
      </div>
      {sub ? <p className="tk-tile__sub">{sub}</p> : null}
    </div>
  );
}

/** Searchable dropdown over the whole catalog (thousands of chat models). */
function ModelPicker({
  models,
  selectedIds,
  onToggle,
  maxSelected = 4,
}: {
  models: ModelPrice[];
  selectedIds: string[];
  onToggle: (id: string) => void;
  maxSelected?: number;
}) {
  const { t } = useTranslation("statistics");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState<ProviderPresetId>("all");
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const selected = models.find((m) => m.id === selectedIds[0]) ?? null;
  const atCap = selectedIds.length >= maxSelected;
  const results = useMemo(() => filterModels(models, query, 40, provider), [models, query, provider]);
  const providerLabel = (id: ProviderPresetId): string => {
    if (id === "deepseek") return t("cost.providerDeepSeek");
    if (id === "qwen") return t("cost.providerQwen");
    if (id === "anthropic") return t("cost.providerAnthropic");
    if (id === "openai") return t("cost.providerOpenAI");
    if (id === "opencode") return t("cost.providerOpenCode");
    return t("cost.providerAll");
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
    else setActive(0);
  }, [open]);

  const pick = (m: ModelPrice) => {
    // Multi-select: toggling keeps the popover open so 2-4 models can be picked in one visit.
    onToggle(m.id);
  };

  return (
    <div className="cp-picker" ref={rootRef}>
      <button type="button" className="cp-toggle" onClick={() => setOpen((v) => !v)} aria-haspopup="listbox" aria-expanded={open}>
        <span className="cp-toggle__id">
          {selectedIds.length === 0 ? t("cost.chooseModelEllipsis") : selectedIds.length === 1 ? selected?.id : t("cost.modelsSelected", { count: selectedIds.length })}
        </span>
        {selectedIds.length <= 1 && selected ? <span className="cp-toggle__price">{priceLabel(selected)}</span> : null}
      </button>
      {open ? (
        <div className="cp-pop" role="listbox" aria-label={t("cost.catalogAria")}>
          <div className="cp-search">
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") setOpen(false);
                else if (e.key === "ArrowDown") setActive((a) => Math.min(a + 1, results.length - 1));
                else if (e.key === "ArrowUp") setActive((a) => Math.max(a - 1, 0));
                else if (e.key === "Enter") {
                  const m = results[active];
                  if (m) pick(m);
                  e.preventDefault();
                }
              }}
              placeholder={t("cost.searchPlaceholder", { count: models.length })}
              aria-label={t("cost.searchAria")}
            />
          </div>
          <div className="cp-providers" role="group" aria-label={t("cost.providerFilterAria")}>
            {PROVIDER_PRESETS.map((id) => (
              <button
                key={id}
                type="button"
                className={`cp-provider${id === provider ? " is-on" : ""}`}
                aria-pressed={id === provider}
                onClick={() => {
                  setProvider(id);
                  setActive(0);
                }}
              >
                {providerLabel(id)}
              </button>
            ))}
          </div>
          <ul className="cp-list">
            {results.map((m, i) => (
              <li key={m.id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={selectedIds.includes(m.id)}
                  disabled={atCap && !selectedIds.includes(m.id)}
                  title={atCap && !selectedIds.includes(m.id) ? t("cost.maxModels") : undefined}
                  className={`cp-item${i === active ? " is-active" : ""}`}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => pick(m)}
                >
                  {selectedIds.includes(m.id) ? (
                    <span className="cp-item__check" aria-hidden="true">
                      {"\u2713"}
                    </span>
                  ) : null}
                  <span className="cp-item__id">{m.id}</span>
                  <span className="cp-item__meta">
                    {m.provider ? `${m.provider} · ` : ""}
                    {priceLabel(m)}
                  </span>
                </button>
              </li>
            ))}
            {results.length === 0 ? <li className="cp-empty">{t("cost.noModels", { query })}</li> : null}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
