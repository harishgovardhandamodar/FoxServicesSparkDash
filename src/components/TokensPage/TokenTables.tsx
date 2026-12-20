import { useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { activeTimeZone } from "../../shared/timeZone";
import { formatTokensCompact } from "../../shared/tokenFormat";
import { fmtPct, formatAgo, sortRows, type EndpointRow, type ModelRow, type SortDir } from "./tokenStats";
import { isExternalTokenSource } from "../../shared/tokenSources";
import { Tag } from "../ui/Tag";

const INITIAL_ROWS = 10;
const fmt = formatTokensCompact;

interface Col<T> {
  id: string;
  label: string;
  num?: boolean;
  /** Sort accessor; omit for a non-sortable column. */
  get?: (row: T) => number | string | null;
  /** Direction on first click. */
  first?: SortDir;
}

interface SortState {
  id: string;
  dir: SortDir;
}

function ariaSort(active: boolean, dir: SortDir): "ascending" | "descending" | "none" {
  return active ? (dir === "asc" ? "ascending" : "descending") : "none";
}

/** Sortable, truncating table shell shared by both tables: header buttons, aria-sort, "show all" toggle. */
function SortTable<T>({
  caption,
  cols,
  rows,
  initial,
  rowKey,
  cell,
  noun,
}: {
  caption: string;
  cols: readonly Col<T>[];
  rows: readonly T[];
  initial: SortState;
  rowKey: (row: T) => string;
  cell: (col: Col<T>, row: T) => ReactNode;
  noun: string;
}) {
  const { t } = useTranslation("statistics");
  const [sort, setSort] = useState<SortState>(initial);
  const [all, setAll] = useState(false);
  const sorted = useMemo(() => {
    const col = cols.find((c) => c.id === sort.id);
    return col?.get ? sortRows(rows, col.get, sort.dir) : [...rows];
  }, [rows, cols, sort]);
  const shown = all ? sorted : sorted.slice(0, INITIAL_ROWS);

  const click = (col: Col<T>) =>
    setSort((s) => (s.id === col.id ? { id: col.id, dir: s.dir === "asc" ? "desc" : "asc" } : { id: col.id, dir: col.first ?? (col.num ? "desc" : "asc") }));

  return (
    <>
      <div className="tk-scroll" tabIndex={0} role="region" aria-label={t("tokens.table.scrollable", { caption })}>
        <table className="tk-table">
          <caption className="tk-sr">{caption}</caption>
          <thead>
            <tr>
              {cols.map((c) => (
                <th key={c.id} scope="col" className={c.num ? "is-num" : undefined} aria-sort={c.get ? ariaSort(sort.id === c.id, sort.dir) : undefined}>
                  {c.get ? (
                    <button type="button" onClick={() => click(c)}>
                      {c.label}
                      <span aria-hidden="true" className="tk-sort">{sort.id === c.id ? (sort.dir === "asc" ? "▲" : "▼") : ""}</span>
                    </button>
                  ) : (
                    c.label
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={rowKey(r)}>
                {cols.map((c) => (
                  <td key={c.id} className={c.num ? "is-num mono" : undefined}>
                    {cell(c, r)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {sorted.length > INITIAL_ROWS ? (
        <button type="button" className="btn btn--sm btn--ghost tk-more" onClick={() => setAll((v) => !v)} aria-expanded={all}>
          {all ? t("tokens.table.showTop", { count: INITIAL_ROWS }) : t("tokens.table.showAll", { count: sorted.length, noun })}
        </button>
      ) : null}
    </>
  );
}

function ShareBar({ share }: { share: number }) {
  return (
    <span className="tk-share" title={fmtPct(share)}>
      <span className="tk-share__bar" aria-hidden="true">
        <i style={{ width: `${Math.max(share > 0 ? 2 : 0, share * 100)}%` }} />
      </span>
      <span className="tk-share__pct mono">{fmtPct(share)}</span>
    </span>
  );
}

/** The prompt cell's hover: its exact count and split (prompt the engine never measured is its own part). */
function promptTitle(
  r: Pick<ModelRow, "prompt" | "computed" | "unreported">,
  t: (key: string, values: Record<string, string | number>) => string,
): string {
  const values = { prompt: r.prompt.toLocaleString(), computed: r.computed.toLocaleString(), unreported: r.unreported.toLocaleString() };
  return r.unreported > 0 ? t("tokens.table.promptTitleUnreported", values) : t("tokens.table.promptTitle", values);
}

function CacheCell({ rate, cached, reported }: { rate: number | null; cached: number; reported?: boolean }) {
  const { t } = useTranslation("statistics");
  if (rate == null) {
    return (
      <span className="tk-faint" title={reported === false ? t("tokens.table.cacheUnreported") : t("tokens.table.noPrompt")}>
        {"—"}
      </span>
    );
  }
  return <span title={t("tokens.table.cachedPrompt", { count: cached.toLocaleString() })}>{fmtPct(rate)}</span>;
}

/** Chips for a list of names, folding the overflow into "+N". Chips can drill down when onSelectName is given. */
function NameList({ names, max = 3, onSelectName }: { names: readonly string[]; max?: number; onSelectName?: (name: string) => void }) {
  const extra = names.length - max;
  return (
    <span className="tk-names" title={names.join(", ")}>
      {names.slice(0, max).map((n) =>
        onSelectName ? (
          <button key={n} type="button" className="tk-chip tk-chip--btn" onClick={() => onSelectName(n)} title={n}>
            {n}
          </button>
        ) : (
          <span key={n} className="tk-chip">{n}</span>
        )
      )}
      {extra > 0 ? <span className="tk-chip tk-chip--more">+{extra}</span> : null}
    </span>
  );
}

export function ModelTable({ rows, sparkName, nowMs, onSelectModel }: { rows: readonly ModelRow[]; sparkName: (id: string) => string; nowMs: number; onSelectModel?: (modelId: string) => void }) {
  const { t } = useTranslation("statistics");
  const cols: Col<ModelRow>[] = [
    { id: "model", label: t("tokens.table.model"), get: (r) => r.modelId },
    { id: "generated", label: t("tokens.table.generated"), num: true, get: (r) => r.generated },
    { id: "prompt", label: t("tokens.table.prompt"), num: true, get: (r) => r.prompt },
    { id: "cache", label: t("tokens.table.cached"), num: true, get: (r) => r.cacheRate },
    { id: "total", label: t("tokens.table.total"), num: true, get: (r) => r.total },
    { id: "share", label: t("tokens.table.share"), get: (r) => r.share, first: "desc" },
    { id: "sparks", label: t("tokens.table.activeOn"), get: (r) => r.sparkIds.length, first: "desc" },
    { id: "seen", label: t("tokens.table.lastSeen"), get: (r) => r.lastSeen, first: "desc" },
  ];
  return (
    <SortTable
      caption={t("tokens.table.byModel")}
      noun={t("tokens.table.models")}
      cols={cols}
      rows={rows}
      initial={{ id: "total", dir: "desc" }}
      rowKey={(r) => r.modelId}
      cell={(c, r) => {
        switch (c.id) {
          case "model":
            return onSelectModel ? (
              <button type="button" className="tk-link tk-name" onClick={() => onSelectModel(r.modelId)} title={t("tokens.table.filterModel", { model: r.modelId })}>
                {r.modelId}
              </button>
            ) : (
              <span className="tk-name" title={r.modelId}>{r.modelId}</span>
            );
          case "generated":
            return <span title={r.generated.toLocaleString()}>{fmt(r.generated)}</span>;
          case "prompt":
            return <span title={promptTitle(r, t)}>{fmt(r.prompt)}</span>;
          case "cache":
            return <CacheCell rate={r.cacheRate} cached={r.cached} reported={r.cacheReported} />;
          case "total":
            return <b title={r.total.toLocaleString()}>{fmt(r.total)}</b>;
          case "share":
            return <ShareBar share={r.share} />;
          case "sparks":
            return <NameList names={r.sparkIds.map((id) => (isExternalTokenSource(id) ? `${sparkName(id)} · ${t("tokens.external")}` : sparkName(id)))} />;
          default:
            return r.lastSeen ? <span title={new Date(r.lastSeen).toLocaleString(undefined, { timeZone: activeTimeZone() })}>{formatAgo(r.lastSeen, nowMs)}</span> : <span className="tk-faint">{"—"}</span>;
        }
      }}
    />
  );
}

export function EndpointTable({
  rows,
  sparkName,
  knownSpark,
  onSelectSpark,
  onSelectModel,
}: {
  rows: readonly EndpointRow[];
  sparkName: (id: string) => string;
  /** True when the id belongs to a Spark that still exists (so it can be opened). */
  knownSpark: (id: string) => boolean;
  onSelectSpark?: (id: string) => void;
  onSelectModel?: (modelId: string) => void;
}) {
  const { t } = useTranslation("statistics");
  const cols: Col<EndpointRow>[] = [
    { id: "spark", label: t("tokens.table.spark"), get: (r) => sparkName(r.sparkId) },
    { id: "port", label: t("tokens.table.port"), num: true, get: (r) => r.port, first: "asc" },
    { id: "models", label: t("tokens.table.modelsServed"), get: (r) => r.models.length, first: "desc" },
    { id: "generated", label: t("tokens.table.generated"), num: true, get: (r) => r.generated },
    { id: "prompt", label: t("tokens.table.prompt"), num: true, get: (r) => r.prompt },
    { id: "cache", label: t("tokens.table.cached"), num: true, get: (r) => r.cacheRate },
    { id: "total", label: t("tokens.table.total"), num: true, get: (r) => r.total },
    { id: "share", label: t("tokens.table.share"), get: (r) => r.share, first: "desc" },
  ];
  return (
    <SortTable
      caption={t("tokens.table.byEndpoint")}
      noun={t("tokens.table.endpoints")}
      cols={cols}
      rows={rows}
      initial={{ id: "total", dir: "desc" }}
      rowKey={(r) => `${r.sparkId}:${r.port}`}
      cell={(c, r) => {
        switch (c.id) {
          case "spark":
            return (
              <>
                {onSelectSpark && knownSpark(r.sparkId) ? (
                  <button type="button" className="tk-link" onClick={() => onSelectSpark(r.sparkId)} title={t("tokens.table.openSpark", { name: sparkName(r.sparkId) })}>
                    {sparkName(r.sparkId)}
                  </button>
                ) : (
                  <span className="tk-name">{sparkName(r.sparkId)}</span>
                )}
                {isExternalTokenSource(r.sparkId) ? (
                  <>
                    {" "}
                    <Tag tone="neutral">{t("tokens.external")}</Tag>
                  </>
                ) : null}
              </>
            );
          case "port":
            return r.port > 0 ? r.port : "—";
          case "models":
            return <NameList names={r.models} max={2} onSelectName={onSelectModel} />;
          case "generated":
            return <span title={r.generated.toLocaleString()}>{fmt(r.generated)}</span>;
          case "prompt":
            return <span title={promptTitle(r, t)}>{fmt(r.prompt)}</span>;
          case "cache":
            return <CacheCell rate={r.cacheRate} cached={r.cached} reported={r.cacheReported} />;
          case "total":
            return <b title={r.total.toLocaleString()}>{fmt(r.total)}</b>;
          default:
            return <ShareBar share={r.share} />;
        }
      }}
    />
  );
}
