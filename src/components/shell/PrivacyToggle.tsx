import { useTranslation } from "react-i18next";
import { applyPrivacyMode, usePrivacyMode } from "../../shared/privacy";
import { ShieldIcon } from "../ui/icons";

/**
 * Sidebar toggle for privacy mode: masks IPs, hostnames, serials and similar
 * identifiers across the dashboard's display surfaces (screenshots, shares,
 * wall display). State persists in localStorage; mounted panels follow live.
 */
export function PrivacyToggle() {
  const { t } = useTranslation("shell");
  const on = usePrivacyMode();
  return (
    <button
      type="button"
      className={`rail-item${on ? " is-active" : ""}`}
      aria-pressed={on}
      aria-label={t("sidebar.hideSensitive")}
      title={t("sidebar.hideSensitiveTitle")}
      onClick={() => applyPrivacyMode(!on)}
    >
      <ShieldIcon className="h-4 w-4" />
      <span className="rail-item__name">{t("sidebar.hideSensitive")}</span>
      {on ? <span className="tag tag--warn">{t("sidebar.privacyOn")}</span> : null}
    </button>
  );
}
