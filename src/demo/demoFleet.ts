import type { EnergyHistory, FleetEnergy, SparkSnapshot, TokenHistory } from "../api/types";

/**
 * Synthetic demo fleet for /demo: four units (DGX Spark, Mac, NAS, host)
 * whose metrics walk a fixed seeded sequence, so UI review, screenshots and
 * tests never need hardware or secrets. Everything is a pure function of
 * the tick index — the same tick always renders the same fleet.
 */
export const DEMO_SPARK_ID = "demo-spark";
export const DEMO_MAC_ID = "demo-mac";
export const DEMO_NAS_ID = "demo-nas";
export const DEMO_HOST_ID = "demo-host";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

interface Walk {
  temp: number[];
  cpuTemp: number[];
  gpuUse: number[];
  power: number[];
  tok: number[];
}

/** One seeded walk of metric series, generated once at module load. */
function buildWalk(seed: number): Walk {
  const rand = mulberry32(seed);
  const walk = (start: number, step: number, lo: number, hi: number) => {
    const out: number[] = [];
    let v = start;
    for (let i = 0; i < 600; i++) {
      v = clamp(v + (rand() - 0.5) * step, lo, hi);
      out.push(v);
    }
    return out;
  };
  const temp = walk(62, 3, 52, 79);
  return {
    temp,
    cpuTemp: temp.map((t) => t - 14 + (rand() - 0.5) * 2),
    gpuUse: walk(55, 18, 4, 97),
    power: temp.map((t, i) => clamp(70 + (t - 55) * 3.4 + (rand() - 0.5) * 8, 62, 118)),
    tok: walk(58, 26, 0, 96),
  };
}

const WALK = buildWalk(424242);
const at = (series: number[], tick: number) => series[Math.abs(tick) % series.length];

export function isDemoPath(pathname: string = typeof window !== "undefined" ? window.location.pathname : ""): boolean {
  return pathname === "/demo";
}

function baseSpark(id: string, name: string, kind: SparkSnapshot["kind"]): SparkSnapshot {
  return {
    id,
    name,
    kind,
    online: true,
    uptime: 900_000,
    role: "standalone",
    workerNode: false,
    llmMonitoring: true,
    comfyMonitoring: false,
    tailscaleMonitoring: false,
    atticMonitoring: false,
    llmPort: 8888,
    llmPorts: [8888],
    disabledDevices: [],
    disabledInterfaces: [],
    hermes: {
      monitoring: false,
      installed: null,
      version: null,
      updateAvailable: null,
      behindCommits: null,
      checkedAt: null,
      status: "idle",
      startedAt: null,
      finishedAt: null,
      error: null,
    },
    hardware: { device: "NVIDIA DGX Spark", cpuModel: "Grace", cpuCores: 20, totalMemoryGB: 128, gpuChip: "GB10", cudaDriver: null, storageModel: null },
    metrics: {
      gpu: null,
      cpu: null,
      ram: null,
      storage: [],
      network: null,
      unifiedMemory: null,
      llm: [],
      comfy: null,
      tailscale: null,
      attic: null,
    },
  } as unknown as SparkSnapshot;
}

/** The demo fleet at a given 2 s tick (deterministic). */
export function demoSparksAt(tick: number): SparkSnapshot[] {
  const i = Math.abs(Math.floor(tick));
  const temp = at(WALK.temp, i);
  const tok = at(WALK.tok, i);
  const spark = baseSpark(DEMO_SPARK_ID, "DGX Spark", "spark");
  spark.uptime = 900_000 + i * 2;
  spark.lanIp = "192.168.1.50";
  spark.metrics.gpu = {
    usage: Math.round(at(WALK.gpuUse, i)),
    temperature: Math.round(temp),
    vram: { used: 96_000, total: 121_600, available: 25_600, percentage: 79 },
    power: { draw: Math.round(at(WALK.power, i) * 10) / 10, limit: 120 },
  } as never;
  spark.metrics.cpu = { usage: Math.round(at(WALK.gpuUse, i) * 0.6), temperature: Math.round(at(WALK.cpuTemp, i)) } as never;
  spark.metrics.ram = { used: 40_000, total: 124_000, percentage: 32 } as never;
  spark.metrics.storage = [{ label: "/", device: "nvme0n1p2", used: 1_900_000, total: 3_700_000, percentage: 51 }] as never;
  spark.metrics.unifiedMemory = { total: 124_000, available: 84_000, used: 40_000, percentage: 32 } as never;
  spark.metrics.llm = [
    {
      available: true,
      backend: "vllm",
      modelId: "qwen3-32b",
      generationTps: Math.round(tok * 10) / 10,
      perStreamTps: Math.round(tok * 0.42 * 10) / 10,
      prefillTps: 8200,
      requestsRunning: tok > 2 ? 3 : 0,
      slotsActive: tok > 2 ? 3 : 0,
      slotsTotal: 8,
    },
  ] as never;

  const mac = baseSpark(DEMO_MAC_ID, "Mac Studio", "mac");
  mac.uptime = 400_000 + i * 2;
  mac.lanIp = "192.168.1.51";
  mac.metrics.cpu = { usage: 24, temperature: null } as never;
  mac.metrics.ram = { used: 30_000, total: 64_000, percentage: 47 } as never;
  mac.metrics.unifiedMemory = { total: 64_000, available: 34_000, used: 30_000, percentage: 47 } as never;
  mac.metrics.llm = [
    {
      available: true,
      backend: "mlx",
      modelId: "llama-3.3-70b-instruct",
      generationTps: Math.round(at(WALK.tok, i + 150) * 0.5 * 10) / 10,
      perStreamTps: 21,
      prefillTps: 4100,
      requestsRunning: 1,
      slotsActive: 1,
      slotsTotal: 4,
    },
  ] as never;

  const nas = baseSpark(DEMO_NAS_ID, "Synology NAS", "nas");
  nas.uptime = 2_600_000 + i * 2;
  nas.lanIp = "192.168.1.60";
  nas.metrics.storage = [{ label: "/volume1", device: "md0", used: 5_400_000, total: 12_000_000, percentage: 45 }] as never;
  nas.metrics.nas = {
    platform: { vendor: "synology", model: "DS923+", os: "DSM 7.2" },
    drives: [
      { device: "sata1", slot: "Drive 1", kind: "hdd", model: "WD Red Plus 4TB", vendor: "WD", serial: "demo-1", firmware: "1.0", capacityBytes: 4e12, temperatureC: 41 },
      { device: "sata2", slot: "Drive 2", kind: "hdd", model: "WD Red Plus 4TB", vendor: "WD", serial: "demo-2", firmware: "1.0", capacityBytes: 4e12, temperatureC: 43 },
    ],
    arrays: [
      { name: "md0", level: "raid1", role: "data", state: "clean", sizeBytes: 4e12, slotsTotal: 2, slotsUp: 2, slotMap: "UU", sync: null, degraded: false },
    ],
    volumes: [{ device: "md0", path: "/volume1", status: "normal", building: false, ssdCache: false }],
    ups: null,
    sampledAt: Date.now(),
  } as never;

  const host = baseSpark(DEMO_HOST_ID, "Backup host", "host");
  host.online = false;
  host.uptime = null;
  host.lanIp = "192.168.1.61";

  return [spark, mac, nas, host];
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

function dayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
function hourKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 13);
}

/** Seeded token history matching the demo fleet (35 days + 72 hours). */
export function demoTokenHistory(nowMs: number = Date.now()): TokenHistory {
  const rand = mulberry32(777);
  const day: TokenHistory["day"] = [];
  const today = Math.floor(nowMs / DAY_MS) * DAY_MS;
  for (let d = 34; d >= 0; d--) {
    const t = today - d * DAY_MS;
    const base = 0.7 + rand() * 0.6;
    day.push({
      t: dayKey(t),
      sparkId: DEMO_SPARK_ID,
      port: 8888,
      modelId: "qwen3-32b",
      promptTokens: Math.round(1_800_000 * base),
      completionTokens: Math.round(420_000 * base),
      cachedTokens: Math.round(900_000 * base),
      cacheReported: true,
      unreportedPromptTokens: 0,
    });
  }
  const hour: TokenHistory["hour"] = [];
  const thisHour = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  for (let h = 71; h >= 0; h--) {
    const t = thisHour - h * HOUR_MS;
    const base = 0.5 + rand() * 1.1;
    hour.push({
      t: hourKey(t),
      sparkId: DEMO_SPARK_ID,
      port: 8888,
      modelId: "qwen3-32b",
      promptTokens: Math.round(85_000 * base),
      completionTokens: Math.round(20_000 * base),
      cachedTokens: Math.round(40_000 * base),
      cacheReported: true,
      unreportedPromptTokens: 0,
    });
  }
  return { generatedAt: nowMs, retention: { days: 35, hours: 72 }, firstDay: day[0]?.t ?? null, firstHour: hour[0]?.t ?? null, day, hour };
}

/** Seeded fleet-energy history (31 days of hourly rows for the two energy units). */
export function demoEnergyHistory(nowMs: number = Date.now()): EnergyHistory {
  const rand = mulberry32(31337);
  const thisHour = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  const hourly: EnergyHistory["hourly"] = [];
  for (let h = 31 * 24 - 1; h >= 0; h--) {
    const t = thisHour - h * HOUR_MS;
    const hourOfDay = new Date(t).getUTCHours();
    const diurnal = 0.75 + 0.45 * Math.sin(((hourOfDay - 6) / 24) * Math.PI * 2);
    const sparkWh = Math.round((95 * diurnal + rand() * 18) * 10) / 10;
    const macWh = Math.round((38 * diurnal + rand() * 9) * 10) / 10;
    const tokens = Math.round(18_000 * diurnal * (0.7 + rand() * 0.6));
    hourly.push({
      t,
      nodeWh: { [DEMO_SPARK_ID]: sparkWh, [DEMO_MAC_ID]: macWh },
      nodeCoverageMs: { [DEMO_SPARK_ID]: HOUR_MS, [DEMO_MAC_ID]: HOUR_MS },
      avgWatts: Math.round(sparkWh + macWh),
      fleetEnergyWh: Math.round((sparkWh + macWh) * 10) / 10,
      fleetCoverageMs: HOUR_MS,
      outputTokens: tokens,
      coveredOutputTokens: tokens,
    });
  }
  return {
    estimated: true,
    membershipChanged: false,
    generatedAt: nowMs,
    retentionMs: 31 * DAY_MS,
    nodeIds: [DEMO_SPARK_ID, DEMO_MAC_ID],
    hourly,
  } as unknown as EnergyHistory;
}

/** Rolling fleet-energy summary derived from the seeded history. */
export function demoFleetEnergy(nowMs: number = Date.now()): FleetEnergy {
  const history = demoEnergyHistory(nowMs);
  const last24 = history.hourly.slice(-24);
  const sumWh = (rows: typeof last24) => rows.reduce((s, r) => s + r.fleetEnergyWh, 0);
  const tokens24 = last24.reduce((s, r) => s + r.coveredOutputTokens, 0);
  const wh24 = sumWh(last24);
  return {
    estimated: true,
    membershipChanged: false,
    restartRequired: false,
    trackedNodeIds: [DEMO_SPARK_ID, DEMO_MAC_ID],
    currentNodeIds: [DEMO_SPARK_ID, DEMO_MAC_ID],
    freshNodeCount: 2,
    staleNodeIds: [],
    currentWatts30s: 132,
    energy24hKwh: Math.round((wh24 / 1000) * 100) / 100,
    energy31dKwh: Math.round((sumWh(history.hourly) / 1000) * 100) / 100,
    whPerOutputToken24h: tokens24 > 0 ? wh24 / tokens24 : null,
    outputTokens24h: tokens24,
    coverage24hMs: 24 * HOUR_MS,
    coverage24hWindowMs: 24 * HOUR_MS,
    coverage31dMs: 31 * 24 * HOUR_MS,
    nodeCoverage24hMs: { [DEMO_SPARK_ID]: 24 * HOUR_MS, [DEMO_MAC_ID]: 24 * HOUR_MS },
    nodeCoverage31dMs: { [DEMO_SPARK_ID]: 31 * 24 * HOUR_MS, [DEMO_MAC_ID]: 31 * 24 * HOUR_MS },
    hourlyWatts24h: last24.map((r) => Math.round(r.fleetEnergyWh)),
    hourlyReportingNodeCount24h: last24.map(() => 2),
  } as unknown as FleetEnergy;
}

/** Seeded GPU-temperature history for a demo unit (temps chart). */
export function demoGpuHistory(windowMs: number, nowMs: number = Date.now()): { t: number[]; u: Array<number | null>; c: Array<number | null>; p: Array<number | null> } {
  const count = Math.max(2, Math.min(240, Math.round(windowMs / (5 * 60_000)) || 60));
  const step = windowMs / count;
  const end = Math.floor(nowMs / 60_000) * 60_000;
  const t: number[] = [];
  const u: Array<number | null> = [];
  const c: Array<number | null> = [];
  const p: Array<number | null> = [];
  for (let i = 0; i < count; i++) {
    const atMs = end - (count - 1 - i) * step;
    const tick = Math.floor((atMs - end) / 2000);
    t.push(Math.round(atMs));
    c.push(Math.round(at(WALK.temp, tick)));
    u.push(Math.round(at(WALK.gpuUse, tick)));
    p.push(Math.round(at(WALK.power, tick) * 10) / 10);
  }
  return { t, u, c, p };
}
