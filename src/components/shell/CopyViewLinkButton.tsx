import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { copyViewLink } from "../../shared/urlState";

/** "Copy view link" button: copies the current URL (view state included). */
export function CopyViewLinkButton() {
  const { t } = useTranslation("shell");
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  return (
    <button
      type="button"
      className="btn btn--sm btn--ghost"
      onClick={() => {
        void copyViewLink().then((ok) => {
          if (!ok) return;
          setCopied(true);
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setCopied(false), 2000);
        });
      }}
    >
      {copied ? t("views.copied") : t("views.copyLink")}
    </button>
  );
}
