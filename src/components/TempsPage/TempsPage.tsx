import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CopyViewLinkButton } from "../shell/CopyViewLinkButton";
import { CustomRangePicker, isoDaysAgo, todayIso } from "../shell/CustomRangePicker";
import { onViewParamsChange, readViewParam, writeViewParams } from "../../shared/urlState";
import { getGpuHistory, type GpuHistoryResponse } from "../../api/client";
import type { SparkSnapshot } from "../../api/types";
import { seriesSegments, type Pt } from "../SparkPage/chartMath";
import { useElementWidth } from "../ui/useElementWidth";
import { ContractIcon, ExpandIcon } from "../ui/icons";
import {
  TEMPS_RANGES,
  parseTempsRange,
  seriesStats,
  tempDomain,
  tempSeriesOf,
  tempsAxisLabels,
  toPoints,
  type TempsRange,
  type TempDomain,
  type TempSeries,
  type TempStats,
} from "./tempsStats";
import "../../styles/temps.css";

const POLL_MS = 60_000;
const HEIGHT = 190;
/** Taller plot when a card is clicked open to the full grid width. */
const HEIGHT_WIDE = 320;
const PAD = { l: 34, r: 10, t: 10, b: 24 };
const MAX_POINTS = 240;

/** Line colours in card order: the fleet uses the accent, cards of one host use the palette. */
const FLEET_COLORS = ["var(--color-accent)", "var(--color-info)", "var(--color-violet)", "var(--color-success)", "var(--color-warning)"];

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function readPref(): string | null {
  try {
    return localStorage.getItem("foxdash.temps.range");
  } catch {
    return null;
  }
}

function writePref(value: TempsRange) {
  try {
    localStorage.setItem("foxdash.temps.range", value);
  } catch {
    /* a preference is a convenience */
  }
}

export function TempsPage({ sparks, onSelectSpark }: { sparks: SparkSnapshot[]; onSelectSpark?: (id: string) => void }) {
  const { t } = useTranslation("statistics");
  const [range, setRange] = useState<TempsRange>(() => {
    const fromUrl = readViewParam("range");
    return fromUrl ? parseTempsRange(fromUrl) : parseTempsRange(readPref());
  });
  const [customRange, setCustomRange] = useState<{ start: string; end: string }>(() => {
    const urlStart = readViewParam("customStart");
    const urlEnd = readViewParam("customEnd");
    if (urlStart && urlEnd) return { start: urlStart, end: urlEnd };
    try {
      const raw = localStorage.getItem("foxdash.temps.custom");
      const parsed = raw ? (JSON.parse(raw) as { start?: string; end?: string }) : null;
      if (parsed?.start && parsed?.end) return { start: parsed.start, end: parsed.end };
    } catch {
      /* ignore */
    }
    return { start: isoDaysAgo(6), end: todayIso() };
  });
  const customBounds = range === "custom"
    ? { startMs: Date.parse(`${customRange.start}T00:00:00Z`), endMs: Date.parse(`${customRange.end}T00:00:00Z`) + 86_400_000 }
    : null;
  const [wideId, setWideId] = useState<string | null>(null);
  const [data, setData] = useState<Record<string, GpuHistoryResponse>>({});
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const rangeDef = TEMPS_RANGES.find((r) => r.id === range)!;
  const rangeMs = range === "custom" && customBounds && Number.isFinite(customBounds.startMs)
    ? Math.min(366 * 86_400_000, Math.max(3_600_000, Date.now() - customBounds.startMs))
    : rangeDef.ms;
  // The id list only changes when the fleet does, so the poll refetches then (and on range change).
  const sparkIds = useMemo(() => sparks.map((s) => s.id).join(","), [sparks]);

  const load = useCallback(() => {
    const ids = sparkIds ? sparkIds.split(",") : [];
    return Promise.all(ids.map((id) => getGpuHistory(id, rangeMs).then((r) => [id, r] as const)))
      .then((pairs) => {
        setData(Object.fromEntries(pairs));
        setError(null);
        setLoaded(true);
      })
      .catch((err) => setError(errMsg(err)));
  }, [sparkIds, rangeMs]);

  useEffect(() => {
    let last = 0;
    const run = () => {
      last = Date.now();
      void load();
    };
    run();
    const timer = window.setInterval(() => {
      if (!document.hidden) run();
    }, POLL_MS);
    const onVisible = () => {
      if (!document.hidden && Date.now() - last >= POLL_MS) run();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  const pickRange = (id: TempsRange) => {
    setRange(id);
    writePref(id);
  };

  useEffect(() => {
    writeViewParams({
      range,
      customStart: range === "custom" ? customRange.start : null,
      customEnd: range === "custom" ? customRange.end : null,
    });
  }, [range, customRange]);

  useEffect(
    () =>
      onViewParamsChange(() => {
        const r = readViewParam("range");
        if (r) setRange(parseTempsRange(r));
        const cs = readViewParam("customStart");
        const ce = readViewParam("customEnd");
        if (cs && ce) setCustomRange({ start: cs, end: ce });
      }),
    []
  );

  const withData = sparks.filter((s) => data[s.id]?.t.length);

  return (
    <div className="tp">
      <div className="page-head">
        <div>
          <h1>{t("temps.title")}</h1>
          <p className="page-head__sub">
            {t("temps.subtitle", { range: tempsRangeLong(t, range) })}
          </p>
        </div>
        <div className="page-head__tools">
          <div className="seg" role="group" aria-label={t("temps.rangeAria")}>
            {TEMPS_RANGES.map((r) => (
              <button key={r.id} type="button" aria-pressed={range === r.id} className={range === r.id ? "is-on" : ""} onClick={() => pickRange(r.id)}>
                {r.id === "24h" ? t("temps.last24") : r.id === "7d" ? t("temps.last7") : r.id === "14d" ? t("temps.last14") : r.id === "30d" ? t("temps.last30") : t("temps.rangeCustom")}
              </button>
            ))}
          </div>
          {range === "custom" ? (
            <CustomRangePicker
              value={customRange}
              onApply={(next) => {
                setCustomRange(next);
                try {
                  localStorage.setItem("foxdash.temps.custom", JSON.stringify(next));
                } catch {
                  /* ignore */
                }
              }}
            />
          ) : null}
          <CopyViewLinkButton />
        </div>
      </div>
      {error && !loaded ? (
        <section className="panel tp-state" role="alert">
          <h2>{t("temps.loadError")}</h2>
          <p>{error}</p>
          <button type="button" className="btn btn--primary btn--sm" onClick={() => void load()}>{t("temps.retry")}</button>
        </section>
      ) : !loaded ? (
        <section className="panel tp-state" role="status" aria-live="polite">
          <h2>{t("temps.loading")}</h2>
        </section>
      ) : withData.length === 0 ? (
        <section className="panel tp-state" role="status">
          <h2>{t("temps.warming")}</h2>
          <p>{t("temps.empty")}</p>
        </section>
      ) : (
        <div className="tp-grid">
          {withData.map((s, i) => (
            <TempCard
              key={s.id}
              spark={s}
              resp={data[s.id]}
              rangeMs={rangeMs}
              color={FLEET_COLORS[i % FLEET_COLORS.length]}
              onSelectSpark={onSelectSpark}
              bounds={range === "custom" ? customBounds : null}
              wide={wideId === s.id}
              onToggleWide={() => setWideId((cur) => (cur === s.id ? null : s.id))}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function tempsRangeLong(t: ReturnType<typeof useTranslation>["t"], range: TempsRange) {
  return range === "24h"
    ? t("temps.range24hLong")
    : range === "7d"
      ? t("temps.range7dLong")
      : range === "14d"
        ? t("temps.range14dLong")
        : range === "30d"
          ? t("temps.range30dLong")
          : t("temps.rangeCustomLong");
}

interface Line {
  label: string;
  color: string;
  /** In-range points, time-sorted (stats + hover readout). */
  pts: Pt[];
  segs: Pt[][];
  stats: TempStats | null;
}

/** Nearest point to a timestamp in a time-sorted series (hover readout). */
function nearestPt(pts: Pt[], at: number): Pt | null {
  if (!pts.length) return null;
  let lo = 0;
  let hi = pts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].at < at) lo = mid + 1;
    else hi = mid;
  }
  const after = pts[lo];
  const before = pts[lo - 1];
  if (!before) return after;
  if (!after) return before;
  return Math.abs(before.at - at) <= Math.abs(after.at - at) ? before : after;
}

/** Heat tint for a temperature: amber from 80 °C, red from 90 °C. */
function severityClass(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "";
  if (v >= 90) return " is-danger";
  if (v >= 80) return " is-warn";
  return "";
}

const fmtTemp = (v: number) => `${Math.round(v)}°C`;

function TempCard({
  spark,
  resp,
  rangeMs,
  color,
  onSelectSpark,
  bounds = null,
  wide = false,
  onToggleWide,
}: {
  spark: SparkSnapshot;
  resp: GpuHistoryResponse | undefined;
  rangeMs: number;
  color: string;
  onSelectSpark?: (id: string) => void;
  bounds?: { startMs: number; endMs: number } | null;
  wide?: boolean;
  onToggleWide?: () => void;
}) {
  const { t } = useTranslation("statistics");
  const [wrapRef, width] = useElementWidth(640);
  const [hoverAt, setHoverAt] = useState<number | null>(null);
  const endAt = resp?.t.length ? resp.t[resp.t.length - 1] : 0;
  const series: TempSeries[] = resp ? tempSeriesOf(resp) : [];
  const multi = series.length > 1;

  const lines = useMemo<Line[]>(() => {
    if (!resp || !endAt) return [];
    // Identical card names (two RTX 5080s) get numbered so rows differ.
    const seen = new Map<string, number>();
    return series.map((s, i) => {
      const pts = toPoints(resp.t, s.c).filter((p) => !bounds || (p.at >= bounds.startMs && p.at < bounds.endMs));
      let label = s.label;
      if (multi) {
        const n = (seen.get(s.label) ?? 0) + 1;
        seen.set(s.label, n);
        if (series.filter((x) => x.label === s.label).length > 1) label = `${s.label} ${n}`;
      }
      return {
        label,
        color: multi ? FLEET_COLORS[i % FLEET_COLORS.length] : color,
        pts,
        segs: seriesSegments(pts, rangeMs, endAt, MAX_POINTS),
        stats: seriesStats(pts),
      };
    });
  }, [resp, series, multi, endAt, rangeMs, color, bounds]);

  const domain = useMemo<TempDomain>(
    () => tempDomain(lines.flatMap((l) => l.pts.map((p) => p.value))),
    [lines]
  );

  const [axA, axB] = tempsAxisLabels(rangeMs);
  const now = spark.online ? spark.metrics?.gpu?.temperature : null;
  const hasLines = lines.some((l) => l.segs.some((seg) => seg.length > 1));
  const single = !multi && lines.length === 1 ? lines[0] : null;

  return (
    <section className={`panel tp-card${wide ? " is-wide" : ""}`} onClick={onToggleWide}>
      <div className="tp-card__head">
        <button
          type="button"
          className="tp-card__name"
          onClick={(e) => {
            e.stopPropagation();
            onSelectSpark?.(spark.id);
          }}
        >
          {spark.name}
        </button>
        <span className="tp-card__tools">
          <span className={`tp-card__now${spark.online ? "" : " is-offline"}${severityClass(now)}`}>
            {now != null && Number.isFinite(now) ? t("temps.now", { temperature: Math.round(now) }) : spark.online ? "" : t("temps.offline")}
          </span>
          <button
            type="button"
            className="btn btn--ghost btn--sm tp-expandbtn"
            aria-label={wide ? t("temps.collapse") : t("temps.expand")}
            aria-pressed={wide}
            title={wide ? t("temps.collapse") : t("temps.expand")}
            onClick={(e) => {
              e.stopPropagation();
              onToggleWide?.();
            }}
          >
            {wide ? <ContractIcon className="h-3.5 w-3.5" /> : <ExpandIcon className="h-3.5 w-3.5" />}
          </button>
        </span>
      </div>
      <div className="tp-plotwrap" ref={wrapRef}>
        {hasLines ? (
          <TempSvg
            lines={lines}
            width={width}
            height={wide ? HEIGHT_WIDE : HEIGHT}
            endAt={endAt}
            rangeMs={rangeMs}
            domain={domain}
            axis={[axA, axB]}
            multi={multi}
            hoverAt={hoverAt}
            onHover={setHoverAt}
          />
        ) : (
          <p className="tp-card__empty">{t("temps.noSamples")}</p>
        )}
      </div>
      {hasLines && single?.stats ? (
        <div className="tp-stats">
          <span className="tp-stat">
            <span className="tp-stat__k">{t("temps.min")}</span>
            <span className="tp-stat__v">{fmtTemp(single.stats.min)}</span>
          </span>
          <span className="tp-stat">
            <span className="tp-stat__k">{t("temps.avg")}</span>
            <span className="tp-stat__v">{fmtTemp(single.stats.avg)}</span>
          </span>
          <span className={`tp-stat${severityClass(single.stats.max)}`}>
            <span className="tp-stat__k">{t("temps.max")}</span>
            <span className="tp-stat__v">{fmtTemp(single.stats.max)}</span>
          </span>
        </div>
      ) : null}
      {hasLines && multi ? (
        <div className="tp-srows">
          {lines.map((l) => (
            <div className="tp-srow" key={l.label}>
              <span className="tp-srow__label">
                <span className="tp-dot" style={{ "--c": l.color } as React.CSSProperties} aria-hidden="true" />
                {l.label}
              </span>
              <span className="tp-srow__vals">
                <b className={severityClass(l.stats?.now ?? null)}>{l.stats?.now != null ? fmtTemp(l.stats.now) : "—"}</b>
                <span>{l.stats ? `${fmtTemp(l.stats.min)}–${fmtTemp(l.stats.max)}` : "—"}</span>
                <span>
                  {t("temps.avg")} {l.stats ? fmtTemp(l.stats.avg) : "—"}
                </span>
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

/**
 * Responsive SVG plot on the auto-scaled domain (see tempDomain):
 * gradient area fill, end dots, and a hover crosshair with a per-series
 * readout. Rendered at the measured card width so strokes stay 1–2 px.
 */
function TempSvg({
  lines,
  width,
  height,
  endAt,
  rangeMs,
  domain,
  axis,
  multi,
  hoverAt,
  onHover,
}: {
  lines: Line[];
  width: number;
  height: number;
  endAt: number;
  rangeMs: number;
  domain: TempDomain;
  axis: [string, string];
  multi: boolean;
  hoverAt: number | null;
  onHover: (at: number | null) => void;
}) {
  const { t, i18n } = useTranslation("statistics");
  const svgRef = useRef<SVGSVGElement | null>(null);
  const uid = useId().replace(/:/g, "");
  const iw = Math.max(10, width - PAD.l - PAD.r);
  const ih = height - PAD.t - PAD.b;
  const clipId = `${uid}-plot`;
  const startAt = endAt - rangeMs;
  const span = Math.max(1, domain.hi - domain.lo);
  const xOf = (at: number) => PAD.l + ((at - startAt) / rangeMs) * iw;
  const yOf = (v: number) => PAD.t + ih - ((Math.max(domain.lo, Math.min(domain.hi, v)) - domain.lo) / span) * ih;
  const d = (seg: Pt[]) => seg.map((p, i) => `${i ? "L" : "M"}${xOf(p.at).toFixed(1)} ${yOf(p.value).toFixed(1)}`).join(" ");
  const area = (seg: Pt[]) =>
    `${d(seg)} L${xOf(seg[seg.length - 1].at).toFixed(1)} ${yOf(domain.lo).toFixed(1)} L${xOf(seg[0].at).toFixed(1)} ${yOf(domain.lo).toFixed(1)} Z`;

  const hovered = (
    hoverAt != null
      ? lines.map((l) => ({ line: l, pt: nearestPt(l.pts, hoverAt) })).filter((h): h is { line: Line; pt: Pt } => h.pt != null)
      : []
  );
  const timeFmt = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }),
    [i18n.language]
  );

  const handleMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    const frac = Math.min(1, Math.max(0, (e.clientX - rect.left - PAD.l) / iw));
    onHover(startAt + frac * rangeMs);
  };

  return (
    <>
      <svg
        ref={svgRef}
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className="tp-plot"
        role="img"
        aria-label={t("temps.chartAria")}
        onPointerMove={handleMove}
        onPointerLeave={() => onHover(null)}
        style={{ touchAction: "pan-y" }}
      >
        <defs>
          <clipPath id={clipId}>
            <rect x={PAD.l} y={PAD.t} width={iw} height={ih} />
          </clipPath>
          {lines.map((l, i) => (
            <linearGradient key={i} id={`${uid}-g${i}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor={l.color} stopOpacity={multi ? 0.16 : 0.3} />
              <stop offset="1" stopColor={l.color} stopOpacity={0} />
            </linearGradient>
          ))}
        </defs>
        {domain.ticks.map((tick) => (
          <g key={tick}>
            <line x1={PAD.l} x2={width - PAD.r} y1={yOf(tick)} y2={yOf(tick)} stroke="var(--color-border)" strokeDasharray={tick === domain.lo ? undefined : "2 4"} />
            <text x={PAD.l - 6} y={yOf(tick) + 3.5} textAnchor="end">
              {tick === domain.ticks[domain.ticks.length - 1] ? `${tick}°C` : tick}
            </text>
          </g>
        ))}
        <text x={PAD.l} y={height - 4} textAnchor="start">
          {axis[0]}
        </text>
        <text x={PAD.l + iw / 2} y={height - 4} textAnchor="middle">
          {axis[1]}
        </text>
        <text x={width - PAD.r} y={height - 4} textAnchor="end">
          {t("temps.nowAxis")}
        </text>
        <g clipPath={`url(#${clipId})`}>
          {lines.map((l, i) =>
            l.segs
              .filter((seg) => seg.length > 1)
              .map((seg, si, arr) => {
                const last = seg[seg.length - 1];
                return (
                  <g key={`${i}-${si}`}>
                    <path d={area(seg)} fill={`url(#${uid}-g${i})`} />
                    <path d={d(seg)} fill="none" stroke={l.color} strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />
                    {si === arr.length - 1 && <circle cx={xOf(last.at)} cy={yOf(last.value)} r="3" fill={l.color} />}
                  </g>
                );
              })
          )}
          {hoverAt != null && (
            <line
              x1={xOf(hoverAt)}
              x2={xOf(hoverAt)}
              y1={PAD.t}
              y2={PAD.t + ih}
              stroke="var(--color-faint, var(--color-muted))"
              strokeWidth="1"
              strokeDasharray="3 3"
            />
          )}
          {hovered.map((h) => (
            <circle key={h.line.label} cx={xOf(h.pt.at)} cy={yOf(h.pt.value)} r="3.5" fill={h.line.color} stroke="var(--color-surface)" strokeWidth="1.5" />
          ))}
        </g>
      </svg>
      {hoverAt != null && hovered.length > 0 ? (
        <div className="tp-tip" style={{ left: Math.min(xOf(hoverAt) + 10, Math.max(0, width - 224)) }}>
          <div className="tp-tip__time">{timeFmt.format(hoverAt)}</div>
          {hovered.map((h) => (
            <div className="tp-tip__row" key={h.line.label}>
              <span className="tp-dot" style={{ "--c": h.line.color } as React.CSSProperties} aria-hidden="true" />
              {multi ? <span className="tp-tip__label">{h.line.label}</span> : null}
              <b>{fmtTemp(h.pt.value)}</b>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}
