import { describe, expect, it } from "vitest";
import { buildFleetReport, type FleetReportLabels } from "./fleetReport";

const L: FleetReportLabels = {
  title: "Fleet weekly report",
  generatedAt: "Generated",
  availability: "Availability",
  onlineCount: "{{online}} of {{total}} units online",
  offlineUnits: "Offline:",
  allOnline: "All units online",
  alerts: "Alerts",
  noAlerts: "No firing alerts",
  tokens: "Tokens (last 7 days)",
  tokensUnavailable: "Token totals unavailable",
  generated: "Generated",
  prompt: "Prompt",
  cached: "Cached",
  topModels: "Top models",
  cost: "Cost (last 7 days)",
  costAtModel: "Priced as {{model}}: ${{cost}} (cache savings ${{savings}})",
  costUnavailable: "Select a hosted model",
  energy: "Energy",
  energyUnavailable: "Energy unavailable",
  energy24h: "Last 24 hours",
  energy31d: "Last 31 days",
  currentPower: "Current draw",
  efficiency: "Efficiency (per 1M generated tokens)",
  benchmarks: "Recent benchmark finishes",
  noBenchmarks: "No finished benchmarks in recent activity",
  unknown: "unknown",
};

describe("buildFleetReport", () => {
  it("assembles availability, alerts, tokens, cost, energy and bench sections", () => {
    const md = buildFleetReport(
      {
        generatedAt: Date.UTC(2026, 11, 20, 12, 0),
        units: [
          { name: "alpha", online: true },
          { name: "beta", online: false },
        ],
        alertLines: ["alpha: GPU is running hot"],
        tokens7d: { prompt: 2_000_000, completion: 500_000, cached: 250_000 },
        topModels: [{ modelId: "qwen3", total: 2_500_000 }],
        cost: { modelId: "gpt-test", totalCost: 12.5, cacheSavings: 1.25 },
        energy: { energy24hKwh: 24.5, energy31dKwh: 700, currentWatts: 842.4, whPerOutputToken: 0.002 },
        benchHighlights: ["Decode bench finished on alpha: 86 tok/s"],
      },
      L
    );

    expect(md).toContain("# Fleet weekly report");
    expect(md).toContain("2026-12-20T12:00:00.000Z");
    expect(md).toContain("1 of 2 units online");
    expect(md).toContain("Offline: beta");
    expect(md).toContain("- alpha: GPU is running hot");
    expect(md).toContain("- Generated: 500k");
    expect(md).toContain("- Prompt: 2M");
    expect(md).toContain("qwen3 (2.5M)");
    expect(md).toContain("Priced as gpt-test: $12.50 (cache savings $1.25)");
    expect(md).toContain("- Last 24 hours: 24.50 kWh");
    expect(md).toContain("- Current draw: 842 W");
    expect(md).toContain("- Efficiency (per 1M generated tokens): 2,000 Wh");
    expect(md).toContain("- Decode bench finished on alpha: 86 tok/s");
  });

  it("degrades missing sections to unavailable lines instead of zeros", () => {
    const md = buildFleetReport(
      {
        generatedAt: Date.UTC(2026, 11, 20),
        units: [{ name: "alpha", online: true }],
        alertLines: [],
        tokens7d: null,
        topModels: [],
        cost: null,
        energy: null,
        benchHighlights: [],
      },
      L
    );
    expect(md).toContain("All units online");
    expect(md).toContain("No firing alerts");
    expect(md).toContain("Token totals unavailable");
    expect(md).toContain("Select a hosted model");
    expect(md).toContain("Energy unavailable");
    expect(md).toContain("No finished benchmarks in recent activity");
  });

  it("shows unknown for missing energy figures within a present section", () => {
    const md = buildFleetReport(
      {
        generatedAt: Date.UTC(2026, 11, 20),
        units: [],
        alertLines: [],
        tokens7d: { prompt: 0, completion: 0, cached: 0 },
        topModels: [],
        cost: null,
        energy: { energy24hKwh: null, energy31dKwh: 5, currentWatts: null, whPerOutputToken: null },
        benchHighlights: [],
      },
      L
    );
    expect(md).toContain("- Last 24 hours: unknown");
    expect(md).toContain("- Last 31 days: 5.00 kWh");
    expect(md).toContain("Top models: unknown");
  });
});
