/**
 * Fleet weekly report: a Markdown summary assembled from data the Overview
 * already polls (availability, firing alerts) plus one-shot fetches for
 * tokens/cost/energy/bench highlights. Pure string building lives here so
 * the layout is unit-testable without rendering anything.
 */
import { formatTokensCompact } from "../../shared/tokenFormat";

export interface FleetReportLabels {
  title: string;
  generatedAt: string;
  availability: string;
  onlineCount: string;
  offlineUnits: string;
  allOnline: string;
  alerts: string;
  noAlerts: string;
  tokens: string;
  tokensUnavailable: string;
  generated: string;
  prompt: string;
  cached: string;
  topModels: string;
  cost: string;
  costAtModel: string;
  costUnavailable: string;
  energy: string;
  energyUnavailable: string;
  energy24h: string;
  energy31d: string;
  currentPower: string;
  efficiency: string;
  benchmarks: string;
  noBenchmarks: string;
  unknown: string;
}

export interface FleetReportInput {
  generatedAt: number;
  units: readonly { name: string; online: boolean }[];
  /** Preformatted "Unit: label" strings for firing alerts. */
  alertLines: readonly string[];
  tokens7d: { prompt: number; completion: number; cached: number } | null;
  topModels: readonly { modelId: string; total: number }[];
  cost: { modelId: string; totalCost: number; cacheSavings: number } | null;
  energy: {
    energy24hKwh: number | null;
    energy31dKwh: number | null;
    currentWatts: number | null;
    whPerOutputToken: number | null;
  } | null;
  benchHighlights: readonly string[];
}

const fmtKwh = (v: number | null) => (v == null ? null : `${v.toFixed(2)} kWh`);
const fmtW = (v: number | null) => (v == null ? null : `${Math.round(v)} W`);

export function buildFleetReport(input: FleetReportInput, L: FleetReportLabels): string {
  const lines: string[] = [`# ${L.title}`, "", `${L.generatedAt} ${new Date(input.generatedAt).toISOString()}`, ""];

  const online = input.units.filter((u) => u.online);
  const offline = input.units.filter((u) => !u.online);
  lines.push(`## ${L.availability}`, "", L.onlineCount.replace("{{online}}", String(online.length)).replace("{{total}}", String(input.units.length)));
  lines.push(offline.length > 0 ? `${L.offlineUnits} ${offline.map((u) => u.name).join(", ")}` : L.allOnline);
  lines.push("");

  lines.push(`## ${L.alerts}`, "");
  if (input.alertLines.length === 0) lines.push(L.noAlerts);
  else for (const a of input.alertLines) lines.push(`- ${a}`);
  lines.push("");

  lines.push(`## ${L.tokens}`, "");
  if (input.tokens7d) {
    lines.push(
      `- ${L.generated}: ${formatTokensCompact(input.tokens7d.completion)}`,
      `- ${L.prompt}: ${formatTokensCompact(input.tokens7d.prompt)}`,
      `- ${L.cached}: ${formatTokensCompact(input.tokens7d.cached)}`,
      `- ${L.topModels}: ${input.topModels.length > 0 ? input.topModels.map((m) => `${m.modelId} (${formatTokensCompact(m.total)})`).join(", ") : L.unknown}`
    );
  } else {
    lines.push(L.tokensUnavailable);
  }
  lines.push("");

  lines.push(`## ${L.cost}`, "");
  if (input.cost) {
    lines.push(L.costAtModel.replace("{{model}}", input.cost.modelId).replace("{{cost}}", input.cost.totalCost.toFixed(2)).replace("{{savings}}", input.cost.cacheSavings.toFixed(2)));
  } else {
    lines.push(L.costUnavailable);
  }
  lines.push("");

  lines.push(`## ${L.energy}`, "");
  if (input.energy) {
    const rows: Array<[string, string | null]> = [
      [L.energy24h, fmtKwh(input.energy.energy24hKwh)],
      [L.energy31d, fmtKwh(input.energy.energy31dKwh)],
      [L.currentPower, fmtW(input.energy.currentWatts)],
      [L.efficiency, input.energy.whPerOutputToken == null ? null : `${Math.round(input.energy.whPerOutputToken * 1_000_000).toLocaleString()} Wh`],
    ];
    for (const [label, value] of rows) lines.push(`- ${label}: ${value ?? L.unknown}`);
  } else {
    lines.push(L.energyUnavailable);
  }
  lines.push("");

  lines.push(`## ${L.benchmarks}`, "");
  if (input.benchHighlights.length === 0) lines.push(L.noBenchmarks);
  else for (const b of input.benchHighlights) lines.push(`- ${b}`);
  lines.push("");

  return lines.join("\n");
}
