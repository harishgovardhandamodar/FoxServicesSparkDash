import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchEvents, fetchFleetEnergy } from "../../api/client";
import { fetchLlmTokenTotals } from "../../api/llmTokenClient";
import { fetchModelPrices } from "../../api/costClient";
import type { AlertInstance, SparkSnapshot } from "../../api/types";
import { costOf } from "../CostPage/costStats";
import { entriesFromTotals } from "../TokensPage/tokenStats";
import { downloadText, fileStamp } from "../../shared/download";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { useInertBackground } from "../../hooks/useInertBackground";
import { buildFleetReport, type FleetReportInput, type FleetReportLabels } from "./fleetReport";
import { XIcon } from "../ui/icons";

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

function storedCostModelId(): string | null {
  try {
    const raw = localStorage.getItem("foxdash.cost.models");
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const first = parsed.find((x): x is string => typeof x === "string" && x.length > 0);
        if (first) return first;
      }
    }
    return localStorage.getItem("foxdash.cost.model") || null;
  } catch {
    return null;
  }
}

export function FleetReportDialog({
  open,
  onClose,
  sparks,
  serverAlerts,
}: {
  open: boolean;
  onClose: () => void;
  sparks: readonly SparkSnapshot[];
  serverAlerts: readonly AlertInstance[] | null;
}) {
  const { t } = useTranslation("overview");
  const [report, setReport] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const trapRef = useFocusTrap(open);
  useInertBackground(open);
  const copyTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setReport(null);
    setError(null);
    setCopied(false);

    const labels: FleetReportLabels = {
      title: t("report.title"),
      generatedAt: t("report.generatedAt"),
      availability: t("report.availability"),
      onlineCount: t("report.onlineCount"),
      offlineUnits: t("report.offlineUnits"),
      allOnline: t("report.allOnline"),
      alerts: t("report.alerts"),
      noAlerts: t("report.noAlerts"),
      tokens: t("report.tokens"),
      tokensUnavailable: t("report.tokensUnavailable"),
      generated: t("report.generated"),
      prompt: t("report.prompt"),
      cached: t("report.cached"),
      topModels: t("report.topModels"),
      cost: t("report.cost"),
      costAtModel: t("report.costAtModel"),
      costUnavailable: t("report.costUnavailable"),
      energy: t("report.energy"),
      energyUnavailable: t("report.energyUnavailable"),
      energy24h: t("report.energy24h"),
      energy31d: t("report.energy31d"),
      currentPower: t("report.currentPower"),
      efficiency: t("report.efficiency"),
      benchmarks: t("report.benchmarks"),
      noBenchmarks: t("report.noBenchmarks"),
      unknown: t("report.unknown"),
    };

    void (async () => {
      const [totals, energy, events, prices] = await Promise.all([
        fetchLlmTokenTotals("7d").catch(() => null),
        fetchFleetEnergy().catch(() => null),
        fetchEvents({ limit: 80 }).catch(() => []),
        fetchModelPrices().catch(() => null),
      ]);
      if (cancelled) return;

      let tokens7d: FleetReportInput["tokens7d"] = null;
      let topModels: FleetReportInput["topModels"] = [];
      let cost: FleetReportInput["cost"] = null;
      if (totals) {
        let prompt = 0;
        let completion = 0;
        let cached = 0;
        const byModel = new Map<string, number>();
        for (const s of totals.series ?? []) {
          for (const m of s.models ?? []) {
            prompt += m.promptTokens || 0;
            completion += m.completionTokens || 0;
            cached += m.cachedTokens || 0;
            byModel.set(m.modelId, (byModel.get(m.modelId) ?? 0) + (m.promptTokens || 0) + (m.completionTokens || 0));
          }
        }
        tokens7d = { prompt, completion, cached };
        topModels = [...byModel.entries()]
          .map(([modelId, total]) => ({ modelId, total }))
          .sort((a, b) => b.total - a.total)
          .slice(0, 5);

        const modelId = storedCostModelId();
        const price = modelId ? (prices?.models ?? []).find((m) => m.id === modelId) ?? null : null;
        if (price) {
          const priced = costOf(entriesFromTotals(totals.series ?? []), price);
          cost = { modelId: price.id, totalCost: priced.totalCost, cacheSavings: priced.cacheSavings };
        }
      }

      const benchHighlights = (events ?? [])
        .filter((e) => e.type.startsWith("bench.") && /finished|completed/i.test(e.type))
        .slice(0, 5)
        .map((e) => e.message);

      try {
        setReport(
          buildFleetReport(
            {
              generatedAt: Date.now(),
              units: sparks.map((s) => ({ name: s.name || s.id, online: s.online })),
              alertLines: (serverAlerts ?? []).map((a) => `${a.unitName}: ${a.label}`),
              tokens7d,
              topModels,
              cost,
              energy: energy
                ? {
                    energy24hKwh: energy.energy24hKwh,
                    energy31dKwh: energy.energy31dKwh,
                    currentWatts: energy.currentWatts30s,
                    whPerOutputToken: energy.whPerOutputToken24h,
                  }
                : null,
              benchHighlights,
            },
            labels
          )
        );
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, sparks, serverAlerts, t]);

  if (!open) return null;

  const copy = async () => {
    if (!report) return;
    if (await copyText(report)) {
      setCopied(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <div
      className="fleet-report-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={trapRef}
        className="panel fleet-report"
        role="dialog"
        aria-modal="true"
        aria-labelledby="fleet-report-title"
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
        }}
      >
        <div className="fleet-report__head">
          <h2 id="fleet-report-title" className="panel-title">
            {t("report.title")}
          </h2>
          <button type="button" className="icon-circle" onClick={onClose} aria-label={t("report.close")}>
            <XIcon className="h-4 w-4" />
          </button>
        </div>
        {error ? (
          <p className="diag-error" role="alert">
            {t("report.loadError", { error })}
          </p>
        ) : report ? (
          <pre className="fleet-report__body mono">{report}</pre>
        ) : (
          <p role="status" aria-busy="true">
            {t("report.loading")}
          </p>
        )}
        <div className="fleet-report__actions">
          <button type="button" className="btn btn--sm" disabled={!report} onClick={() => void copy()}>
            {copied ? t("report.copied") : t("report.copy")}
          </button>
          <button
            type="button"
            className="btn btn--sm"
            disabled={!report}
            onClick={() => {
              if (report) downloadText(`foxdash-fleet-report-${fileStamp()}.md`, report, "text/markdown;charset=utf-8");
            }}
          >
            {t("report.download")}
          </button>
          <button type="button" className="btn btn--sm btn--ghost" disabled={!report} onClick={() => window.print()}>
            {t("report.print")}
          </button>
          <button type="button" className="btn btn--sm btn--ghost" onClick={onClose}>
            {t("report.close")}
          </button>
        </div>
      </div>
    </div>
  );
}
