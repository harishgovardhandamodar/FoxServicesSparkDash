import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "../../styles/designpage.css";

const CONTEXT = `flowchart LR
  OP["Operator browser<br/>(React SPA)"]
  SRV["Fox-Dash server<br/>Node ESM, port 5555"]
  OP -->|"REST + WS /ws"| SRV
  SRV -->|"nsenter (local unit)"| L1["Spark-1 (this host)"]
  SRV -->|"SSH exec"| R1["Spark-0 - axiom - Macs - NAS"]
  SRV -->|"HTTP / SSH tunnel"| ENG["LLM engines<br/>Ollama - vLLM :11434/:8888"]
  SRV -->|"HTTP import (cursor)"| GW["Fox-services gateway :8210"]
  SRV -->|"LAN TCP, env-only key"| PLUG["Tuya / LSC smart plugs"]
  SRV -->|"HTTPS, opt-in"| PRICE["Hosted price catalog"]
  SRV -->|"unix socket"| BRIDGE["API-keys bridge (opt-in)"]
  AG["macOS agent (optional)"] -->|"HTTPS poll"| SRV`;

const POLL = `sequenceDiagram
  participant REG as SparkRegistry
  participant MON as SparkMonitor (per unit)
  participant COL as Collectors
  participant NODE as Node (local host or SSH)
  participant SNAP as Snapshot store
  participant WS as /ws broadcast
  participant UI as Browser SPA
  loop Independent poll loop per unit
    MON->>COL: collect(unit)
    COL->>NODE: nsenter probes (local) / sshExec (remote)
    NODE-->>COL: samples or failure
    COL-->>MON: fields (null where unmeasured)
    MON->>SNAP: fold into snapshot
  end
  SNAP-->>WS: changed snapshot
  WS-->>UI: render live cards
  Note over COL,MON: Collector failure never stops the loop, unknown stays unknown, never a fake zero`;

const TRUST = `flowchart TB
  subgraph UNTRUSTED["Untrusted zone"]
    BR["Browser JS and input"]
    LAN["LAN devices<br/>(plugs, engines)"]
  end
  subgraph EDGE["Edge"]
    AUTH["Auth middleware<br/>loopback - bearer - session cookie"]
    GUARD["Host guard + path policy<br/>one job per Spark admission"]
    TERM["Terminal sessions<br/>admin-only, kill switch env"]
  end
  subgraph CORE["Trusted core - container"]
    SRV["Fox-Dash server (root)"]
    CFG["config/ + encrypted secrets store"]
  end
  subgraph HOSTZ["Host and fleet"]
    DROP["setpriv / nsenter drop<br/>to host user, never root shells"]
    SSHZ["SSH nodes<br/>read-only probes"]
    NASZ["NAS units<br/>read-only end to end"]
  end
  BR --> AUTH --> SRV
  AUTH --> GUARD
  AUTH -->|"role readonly: mutations refused"| TERM
  SRV --> CFG
  SRV --> DROP --> SSHZ
  SRV --> NASZ
  LAN -->|"configured targets only"| SRV`;

const GATEWAY = `sequenceDiagram
  participant IMP as Gateway importer
  participant GW as Fox-services gateway
  participant LED as LlmTokenLedger
  participant API as Totals API
  participant UI as Token totals page
  IMP->>GW: GET usage summary (saved cursor)
  GW-->>IMP: rows newer than cursor
  IMP->>LED: append buckets, advance cursor
  LED->>LED: persist totals + daily/hourly buckets
  Note over IMP,GW: First sync backfills lifetime totals, ledger/cursor divergence self-heals
  API->>LED: aggregate selected range
  API-->>UI: per-series totals (CSV series filterable)`;

const PROCESS = `flowchart LR
  MON["SparkMonitor<br/>(one per unit)"]
  COL["Collectors<br/>system - GPU - LLM - NAS - Mac"]
  PROC["Process table + inference activity"]
  HEALTH["Health evaluator"]
  EV["Bounded event log"]
  PAGE["Activity page / alerts"]
  MON --> COL --> PROC --> HEALTH --> EV --> PAGE
  COL -->|"failure caught, fields null"| MON
  SAFE["Process safety net<br/>unhandled rejections logged, loops continue"]
  SAFE -.-> MON`;

const STORAGE = `flowchart TB
  LIVE["Live snapshot (memory)"]
  subgraph HIST["History tiers (config/)"]
    GPU["GPU history<br/>minutes rolling into long tiers"]
    MET["Unit metrics tiers<br/>1m / 15m / hourly samples"]
    TOK["Token ledger<br/>daily buckets + lifetime totals"]
    NRG["Fleet energy<br/>minute buckets folding into monthly archive (Wh, never money)"]
  end
  subgraph FILES["Run artifacts (config/)"]
    BENCH["Bench history + fidelity side files"]
    HALL["Hallucination history<br/>(last 30 per unit)"]
    SET["settings.json + encrypted secrets"]
    EV["Bounded event log"]
  end
  LIVE --> HIST
  SRV2["Feature services"] --> FILES
  HIST -->|"REST history endpoints"| UI2["History pages"]`;

const DEPLOY = `flowchart LR
  DEV["Developer / operator"]
  subgraph HOST["Host"]
    COMP["docker compose<br/>host network - :5555 loopback"]
    MOUNTS["Bind mounts: server/ - dist/ - config/"]
    ENV["FOXDASH_* environment<br/>token - keys - gateway URLs"]
  end
  CONT["Container: node server/index.js"]
  DEV -->|"edit server/, restart container"| COMP
  DEV -->|"npm run build (frontend)"| MOUNTS
  COMP --> CONT
  MOUNTS --> CONT
  ENV --> CONT
  CONT -->|"http://127.0.0.1:5555"| DEV
  DEV2["Dev mode: Vite :5173 + node --watch"] -.-> CONT`;

const MODEL = `classDiagram
  class SparkRegistry {
    +getSpark(id)
    +orderedSnapshots()
  }
  class SparkMonitor {
    +poll()
    +snapshot()
    +stop()
  }
  class Collector {
    <<abstract>>
    +collect(unit)
  }
  class SystemCollector
  class LlmProbe
  class NasProbe
  class MacAgentCollector
  class LlmTokenLedger {
    +credit()
    +aggregate()
  }
  class FleetEnergyTracker
  class TerminalSessions {
    +handleUpgrade()
    +closeAll()
  }
  class ShowcaseManager
  class HallucinationBench
  SparkRegistry "1" o-- "*" SparkMonitor
  SparkMonitor --> Collector
  Collector <|-- SystemCollector
  Collector <|-- LlmProbe
  Collector <|-- NasProbe
  Collector <|-- MacAgentCollector`;

type MermaidLib = typeof import("mermaid").default;

let mermaidPromise: Promise<MermaidLib> | null = null;
function loadMermaid(): Promise<MermaidLib> {
  if (!mermaidPromise) mermaidPromise = import("mermaid").then((m) => m.default);
  return mermaidPromise;
}

function themeVariables(): Record<string, string> {
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
  const surface = v("--color-surface", "#12151a");
  return {
    background: v("--color-bg", "#0b0e13"),
    primaryColor: surface,
    primaryTextColor: v("--color-text-strong", "#e8eaed"),
    primaryBorderColor: v("--color-border", "#2a2f38"),
    secondaryColor: surface,
    tertiaryColor: surface,
    lineColor: v("--color-accent", "#5b8cff"),
    textColor: v("--color-text", "#c9ced6"),
    nodeBorder: v("--color-border", "#2a2f38"),
    clusterBkg: surface,
    edgeLabelBackground: surface,
  };
}

/** One Mermaid diagram, rendered lazily; falls back to its source on failure. */
function Diagram({ source, index, renderTick }: { source: string; index: number; renderTick: number }) {
  const { t } = useTranslation("design");
  const uid = useId().replace(/:/g, "");
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    void (async () => {
      try {
        const mermaid = await loadMermaid();
        if (cancelled) return;
        mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: "base", themeVariables: themeVariables() });
        const out = await mermaid.render(`dp-${uid}-${index}`, source);
        if (!cancelled) setSvg(out.svg);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [source, index, uid, renderTick]);

  if (failed) {
    return (
      <div className="dp-diagram">
        <p className="dp-diagram__note">{t("diagramFallback")}</p>
        <pre className="dp-diagram__source">{source}</pre>
      </div>
    );
  }
  if (!svg) {
    return (
      <div className="dp-diagram" aria-hidden="true">
        <pre className="dp-diagram__source">{source}</pre>
      </div>
    );
  }
  return <div className="dp-diagram" dangerouslySetInnerHTML={{ __html: svg }} />;
}

export function DesignPage() {
  const { t } = useTranslation("design");
  const [renderTick, setRenderTick] = useState(0);
  const sectionsRef = useRef<HTMLDivElement | null>(null);

  // Re-render diagrams when the app theme flips (data-theme on <html>).
  useEffect(() => {
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => setRenderTick((n) => n + 1));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  const sections = useMemo(
    () => [
      { title: t("contextTitle"), intro: t("contextIntro"), diagram: CONTEXT },
      { title: t("collectionTitle"), body: t("collectionBody"), diagram: POLL, diagramTitle: t("collectionPollTitle") },
      { title: t("trustTitle"), body: t("trustBody"), diagram: TRUST },
      { title: t("gatewayTitle"), body: t("gatewayBody"), diagram: GATEWAY, diagramTitle: t("gatewayPollTitle") },
      { title: t("processTitle"), body: t("processBody"), diagram: PROCESS },
      { title: t("storageTitle"), body: t("storageBody"), diagram: STORAGE },
      { title: t("frontendTitle"), body: t("frontendBody") },
      { title: t("deploymentTitle"), body: t("deploymentBody"), diagram: DEPLOY },
      { title: t("modelTitle"), body: t("modelBody"), diagram: MODEL },
    ],
    [t]
  );

  return (
    <div className="dp-page" ref={sectionsRef}>
      <header className="page-head">
        <div>
          <h1>{t("title")}</h1>
          <p className="page-head__sub">{t("subtitle")}</p>
        </div>
      </header>

      <section className="panel dp-section">
        <h2>{t("overviewTitle")}</h2>
        <p>{t("overviewBody")}</p>
      </section>

      {sections.map((s, i) => (
        <section className="panel dp-section" key={s.title}>
          <h2>{s.title}</h2>
          {s.intro ? <p>{s.intro}</p> : null}
          {s.body ? <p>{s.body}</p> : null}
          {s.diagram ? (
            <>
              {s.diagramTitle ? <h3>{s.diagramTitle}</h3> : null}
              <Diagram source={s.diagram} index={i} renderTick={renderTick} />
            </>
          ) : null}
        </section>
      ))}
    </div>
  );
}
