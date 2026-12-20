import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchTokenHistory } from "../../api/client";
import { fetchLlmTokenTotals } from "../../api/llmTokenClient";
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
} from "../TokensPage/tokenStats";
import {
  PROVIDER_PRESETS,
  blendedPerMillion,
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

const POLL_MS = 30_000;
const fmt = formatTokensCompact;
const MODEL_KEY = "foxdash.cost.model";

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
  const [range, setRange] = useState<RangeKey>("7d");
  const [usage, setUsage] = useState<Usage | null>(null);
  const [prices, setPrices] = useState<Prices | null>(null);
  const [pricesError, setPricesError] = useState<string | null>(null);
  const [refreshingPrices, setRefreshingPrices] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [modelId, setModelId] = useState<string>(() => {
    try {
      return localStorage.getItem(MODEL_KEY) || "";
    } catch {
      return "";
    }
  });

  // Usage polls; prices load once (and on retry) so a slow or dead price source
  // never holds the usage view hostage.
  useEffect(() => {
    let cancelled = false;
    const run = () => {
      Promise.all([
        fetchTokenHistory(),
        fetchLlmTokenTotals("all")
          .then((r) => r.series || [])
          .catch(() => null),
      ])
        .then(([history, lifetimeSeries]) => {
          if (cancelled) return;
          setUsage({ history, lifetime: lifetimeSeries ? entriesFromTotals(lifetimeSeries) : null });
          setError(null);
        })
        .catch((e: unknown) => {
          if (!cancelled) setError(e instanceof Error ? e.message : t("cost.usageLoadFailed"));
        });
    };
    run();
    const id = setInterval(() => {
      if (!document.hidden) run();
    }, POLL_MS);
    const onVisible = () => {
      if (!document.hidden) run();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [tick, t]);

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
  }, [tick, t, applyPrices]);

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

  const selectModel = useCallback((id: string) => {
    setModelId(id);
    try {
      localStorage.setItem(MODEL_KEY, id);
    } catch {
      /* private mode: the pick just does not survive a reload */
    }
  }, []);

  const price = useMemo(() => prices?.models.find((m) => m.id === modelId) ?? null, [prices, modelId]);

  const view = useMemo(() => {
    if (!usage || !price) return null;
    const { history, lifetime } = usage;
    const at = Date.now();
    const w = windowFor(range, history, at);
    const inRange: TokenHistoryRow[] = rowsIn(w.spec.unit === "hour" ? history.hour : history.day, w.keys);
    const useLifetime = range === "all" && lifetime != null;
    const priced: readonly Entry[] = useLifetime ? lifetime : inRange;
    // Days the average is spread over: the range length, or — All time — every
    // day tracking has recorded (the Token totals rule), not a fixed 30.
    const days =
      w.spec.count ?? (useLifetime ? trackedBuckets(w.firstKey, "day", at) ?? w.keys.length : w.keys.length);
    return {
      w,
      inRange,
      days,
      cost: costOf(priced, price),
      tally: tallyOf(priced),
      buckets: costBuckets(inRange, w.keys, price),
      useLifetime,
    };
  }, [usage, range, price]);

  const spec = RANGES.find((r) => r.key === range) ?? RANGES[1];
  const unitWord = costUnit(t, spec.unit);
  const rangePhrase = costRangePhrase(t, spec.key);

  const series: BarSeries[] = [
    { id: "input", label: t("cost.input"), color: "var(--color-accent)" },
    { id: "output", label: t("cost.output"), color: "var(--color-violet)" },
  ];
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
        </div>
      </header>

      {error ? (
        <PanelState
          kind="error"
          message={usage ? t("cost.staleError", { error }) : t("cost.loadError", { error })}
          retryLabel={t("cost.retry")}
          onRetry={() => setTick((t) => t + 1)}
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
          </div>
          <ModelPicker models={prices?.models ?? []} selectedId={price?.id ?? null} onSelect={selectModel} />
        </div>
      </section>

      {view && price ? (
        <>
          <CostTiles cost={view.cost} tally={view.tally} range={spec} days={view.days} />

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
                      {r.label}
                    </button>
                  ))}
                </div>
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
            onRetry={() => setTick((t) => t + 1)}
          />
        ) : prices && prices.models.length === 0 ? (
          <PanelState
            kind="empty"
            title={t("cost.noPriceData")}
            message={t("cost.noPriceDataHelp")}
            action={
              <button type="button" className="btn btn--sm" onClick={() => setTick((t) => t + 1)}>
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
  selectedId,
  onSelect,
}: {
  models: ModelPrice[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation("statistics");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState<ProviderPresetId>("all");
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const selected = models.find((m) => m.id === selectedId) ?? null;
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
    onSelect(m.id);
    setOpen(false);
  };

  return (
    <div className="cp-picker" ref={rootRef}>
      <button type="button" className="cp-toggle" onClick={() => setOpen((v) => !v)} aria-haspopup="listbox" aria-expanded={open}>
        <span className="cp-toggle__id">{selected ? selected.id : t("cost.chooseModelEllipsis")}</span>
        {selected ? <span className="cp-toggle__price">{priceLabel(selected)}</span> : null}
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
                  aria-selected={m.id === selectedId}
                  className={`cp-item${i === active ? " is-active" : ""}`}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => pick(m)}
                >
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
