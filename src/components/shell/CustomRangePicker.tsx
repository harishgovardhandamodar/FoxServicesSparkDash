import { useState } from "react";
import { useTranslation } from "react-i18next";

/** ISO day (YYYY-MM-DD) helpers shared by the custom-range pickers. */
export function todayIso(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function isoDaysAgo(days: number, now: Date = new Date()): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Start/end date editor for custom ranges. Days are plain YYYY-MM-DD values;
 * each page converts them into its own bucket/window shape.
 */
export function CustomRangePicker({
  value,
  onApply,
}: {
  value: { start: string; end: string };
  onApply: (range: { start: string; end: string }) => void;
}) {
  const { t } = useTranslation("shell");
  const [start, setStart] = useState(value.start);
  const [end, setEnd] = useState(value.end);
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(start) && /^\d{4}-\d{2}-\d{2}$/.test(end) && end >= start;

  return (
    <span className="custom-range" role="group" aria-label={t("views.customRange")}>
      <label>
        {t("views.customStart")}{" "}
        <input type="date" className="field-input" value={start} max={end} onChange={(e) => setStart(e.target.value)} aria-label={t("views.customStart")} />
      </label>
      <label>
        {t("views.customEnd")}{" "}
        <input type="date" className="field-input" value={end} min={start} onChange={(e) => setEnd(e.target.value)} aria-label={t("views.customEnd")} />
      </label>
      <button type="button" className="btn btn--sm btn--primary" disabled={!valid} onClick={() => onApply({ start, end })}>
        {t("views.customApply")}
      </button>
    </span>
  );
}
