import { useTranslation } from "react-i18next";
import { formatTokensCompact } from "../../shared/tokenFormat";
import type { VisitDigest } from "./visitDigest";

/** Signed compact token delta: "+1.2K", "-300", "0". */
function signedTokens(delta: number): string {
  const sign = delta > 0 ? "+" : delta < 0 ? "-" : "";
  return `${sign}${formatTokensCompact(Math.abs(delta))}`;
}

function signedKwh(delta: number): string {
  const sign = delta > 0 ? "+" : delta < 0 ? "-" : "";
  return `${sign}${Math.abs(delta).toFixed(2)}`;
}

/**
 * "Since your last visit" banner for the Overview: what changed in alerts,
 * availability, today's tokens and rolling energy since the baseline was
 * captured. Purely presentational — visitDigest computes and stores it.
 */
export function VisitDigestBanner({ digest, onDismiss }: { digest: VisitDigest; onDismiss: () => void }) {
  const { t } = useTranslation("overview");
  const lines: string[] = [];
  if (digest.newAlertLabels.length > 0) lines.push(t("digest.newAlerts", { count: digest.newAlertLabels.length, labels: digest.newAlertLabels.join(", ") }));
  if (digest.resolvedAlertLabels.length > 0) lines.push(t("digest.resolvedAlerts", { count: digest.resolvedAlertLabels.length, labels: digest.resolvedAlertLabels.join(", ") }));
  if (digest.cameOnline.length > 0) lines.push(t("digest.cameOnline", { names: digest.cameOnline.join(", ") }));
  if (digest.wentOffline.length > 0) lines.push(t("digest.wentOffline", { names: digest.wentOffline.join(", ") }));
  const tokenDelta = digest.tokenDelta;
  const tokenTrend = digest.tokenTrendDelta;
  if (tokenDelta != null && tokenDelta !== 0 && tokenTrend != null) {
    lines.push(t("digest.tokensTrend", { delta: signedTokens(tokenDelta), trend: signedTokens(tokenTrend) }));
  } else if (tokenDelta != null && tokenDelta !== 0) {
    lines.push(t("digest.tokens", { delta: signedTokens(tokenDelta) }));
  } else if (tokenTrend != null && tokenTrend !== 0) {
    lines.push(t("digest.tokensTrendOnly", { trend: signedTokens(tokenTrend) }));
  }
  const energyDelta = digest.energyDeltaKwh;
  const energyTrend = digest.energyTrendDeltaKwh;
  if (energyDelta != null && Math.abs(energyDelta) >= 0.01 && energyTrend != null) {
    lines.push(t("digest.energyTrend", { delta: signedKwh(energyDelta), trend: signedKwh(energyTrend) }));
  } else if (energyDelta != null && Math.abs(energyDelta) >= 0.01) {
    lines.push(t("digest.energy", { delta: signedKwh(energyDelta) }));
  } else if (energyTrend != null && Math.abs(energyTrend) >= 0.01) {
    lines.push(t("digest.energyTrendOnly", { trend: signedKwh(energyTrend) }));
  }

  return (
    <section className="panel ov-digest" aria-labelledby="ov-digest-title">
      <div className="ov-digest__head">
        <h2 id="ov-digest-title" className="panel-title">
          {t("digest.title")}
        </h2>
        <button type="button" className="btn btn--sm btn--ghost" onClick={onDismiss}>
          {t("digest.dismiss")}
        </button>
      </div>
      <ul className="ov-digest__list">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </section>
  );
}
