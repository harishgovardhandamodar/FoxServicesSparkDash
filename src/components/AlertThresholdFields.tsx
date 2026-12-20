import { useTranslation } from "react-i18next";
import type { SparkConfig } from "../api/types";
import type { AlertThresholds } from "../shared/alertThresholds";

/**
 * Per-unit alert threshold overrides: blank inherits the global default.
 * GPU temperature pairs are only stored when both sides parse in range;
 * the server re-validates everything on save (sanitizeAlertThresholds).
 */
const FIELDS: Array<{
  key: keyof AlertThresholds;
  step: string;
  min: number;
  max: number;
}> = [
  { key: "gpuTempWarnC", step: "1", min: 40, max: 110 },
  { key: "gpuTempCriticalC", step: "1", min: 40, max: 110 },
  { key: "diskPct", step: "1", min: 50, max: 99 },
  { key: "memoryWarnFreeGb", step: "0.5", min: 0.25, max: 64 },
  { key: "memoryCriticalFreeGb", step: "0.5", min: 0.25, max: 64 },
  { key: "linkMinGbps", step: "0.1", min: 0.1, max: 100 },
];

export function AlertThresholdFields({
  thresholds,
  onChange,
}: {
  thresholds: AlertThresholds | null | undefined;
  onChange: (next: AlertThresholds | null) => void;
}) {
  const { t } = useTranslation("devices");
  const labels: Record<keyof AlertThresholds, string> = {
    gpuTempWarnC: t("thresholds.gpuTempWarnC"),
    gpuTempCriticalC: t("thresholds.gpuTempCriticalC"),
    diskPct: t("thresholds.diskPct"),
    memoryWarnFreeGb: t("thresholds.memoryWarnFreeGb"),
    memoryCriticalFreeGb: t("thresholds.memoryCriticalFreeGb"),
    linkMinGbps: t("thresholds.linkMinGbps"),
  };

  const setField = (key: keyof AlertThresholds, raw: string) => {
    const next: AlertThresholds = { ...(thresholds ?? {}) };
    if (raw.trim() === "") {
      delete next[key];
    } else {
      const val = parseFloat(raw);
      if (Number.isNaN(val)) return;
      next[key] = val;
    }
    onChange(Object.values(next).every((v) => v == null) ? null : next);
  };

  return (
    <div className="flex flex-col gap-2">
      <span className="field-label">{t("thresholds.title")}</span>
      <p className="field-hint">{t("thresholds.help")}</p>
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        {FIELDS.map((f) => (
          <label key={f.key} className="flex items-center gap-2 text-xs text-muted">
            <span>{labels[f.key]}</span>
            <input
              type="number"
              min={f.min}
              max={f.max}
              step={f.step}
              inputMode="decimal"
              className="field-input field-input--port"
              aria-label={labels[f.key]}
              placeholder={t("thresholds.inherit")}
              value={thresholds?.[f.key] ?? ""}
              onChange={(e) => setField(f.key, e.target.value)}
            />
          </label>
        ))}
      </div>
    </div>
  );
}
