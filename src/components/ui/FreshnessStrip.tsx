import { useTranslation } from "react-i18next";

export type FreshnessLevel = "live" | "stale" | "reconnecting" | "offline" | "error";

/** One global classification for the telemetry feed, shared by the strip and tests. */
export function freshnessLevel(input: {
  connected: boolean;
  lastValidSnapshotAt: number | null;
  snapshotError: string | null;
  stale: boolean;
  online?: boolean;
}): FreshnessLevel {
  if (input.online === false) return "offline";
  if (input.snapshotError) return "error";
  if (input.stale) return "stale";
  if (input.connected) return "live";
  return "reconnecting";
}

function formatSeconds(intervalMs: number): string {
  return String(Math.round(intervalMs / 100) / 10);
}

/**
 * Persistent strip under the top bar: WebSocket state, snapshot age and poll
 * interval stay visible even when everything is healthy.
 */
export function FreshnessStrip({
  connected,
  lastValidSnapshotAt,
  snapshotError,
  now,
  stale,
  refreshInterval,
  online = true,
  nextRetryAt = null,
}: {
  connected: boolean;
  lastValidSnapshotAt: number | null;
  snapshotError: string | null;
  now: number;
  stale: boolean;
  refreshInterval: number | null;
  online?: boolean;
  nextRetryAt?: number | null;
}) {
  const { t } = useTranslation("shell");
  const level = freshnessLevel({ connected, lastValidSnapshotAt, snapshotError, stale, online });
  const label =
    level === "offline"
      ? t("freshness.offline")
      : level === "error"
        ? t("freshness.error")
        : level === "stale"
          ? t("freshness.stale")
          : level === "live"
            ? t("freshness.live")
            : t("freshness.reconnecting");
  let age: string | null = null;
  if (lastValidSnapshotAt != null) {
    const seconds = Math.max(0, Math.floor((now - lastValidSnapshotAt) / 1000));
    age =
      seconds < 60
        ? t("connection.ageSeconds", { seconds })
        : t("connection.ageMinutes", { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
  }
  return (
    <div
      className={`freshness freshness--${level}`}
      role="status"
      aria-live="off"
      aria-label={t("freshness.aria")}
      title={snapshotError ?? undefined}
    >
      <i className="freshness__dot" aria-hidden="true" />
      <span className="freshness__state">{label}</span>
      {age != null ? (
        <span className="freshness__age">
          {level === "live" ? t("freshness.age", { age }) : t("freshness.lastData", { age })}
        </span>
      ) : null}
      {nextRetryAt != null && level !== "live" && level !== "offline" ? (
        <span className="freshness__retry">
          {t("freshness.retryIn", { seconds: Math.max(1, Math.ceil((nextRetryAt - now) / 1000)) })}
        </span>
      ) : null}
      {refreshInterval != null && refreshInterval > 0 ? (
        <span className="freshness__poll">{t("freshness.poll", { seconds: formatSeconds(refreshInterval) })}</span>
      ) : null}
    </div>
  );
}
