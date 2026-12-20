import { useTranslation } from "react-i18next";

/**
 * Compact per-card marker for data that is being shown from an earlier fetch
 * (stale) or covers only part of its expected inputs (partial).
 */
export function DataStatus({ kind, title }: { kind: "stale" | "partial"; title?: string }) {
  const { t } = useTranslation("shell");
  return (
    <span className={`data-status data-status--${kind}`} role="status" title={title}>
      {kind === "stale" ? t("dataStatus.stale") : t("dataStatus.partial")}
    </span>
  );
}
