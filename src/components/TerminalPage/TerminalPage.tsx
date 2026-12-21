import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SparkSnapshot } from "../../api/types";
import { getRole, getToken, onRoleChange, type AuthRole } from "../../api/authToken";
import { PanelState } from "../ui/PanelState";
import "../../styles/terminalpage.css";

type TermStatus = "disconnected" | "connecting" | "connected" | "error";

interface XtermModules {
  Terminal: typeof import("@xterm/xterm").Terminal;
  FitAddon: typeof import("@xterm/addon-fit").FitAddon;
}

let xtermPromise: Promise<XtermModules> | null = null;
function loadXterm(): Promise<XtermModules> {
  if (!xtermPromise) {
    xtermPromise = Promise.all([
      import("@xterm/xterm"),
      import("@xterm/addon-fit"),
      import("@xterm/xterm/css/xterm.css"),
    ]).then(([xt, fit]) => ({ Terminal: xt.Terminal, FitAddon: fit.FitAddon }));
  }
  return xtermPromise;
}

function terminalWsUrl(): string {
  const token = getToken();
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/ws-terminal${token ? `?token=${encodeURIComponent(token)}` : ""}`;
}

function sshInfo(spark: SparkSnapshot): { user?: string; host?: string } {
  // Snapshots may carry the SSH user/host (never the password); tolerate absence.
  return (spark as unknown as { ssh?: { user?: string; host?: string } }).ssh ?? {};
}

function terminalEligible(spark: SparkSnapshot): boolean {
  if (!spark.online || spark.kind === "nas") return false;
  if (spark.isLocal) return true;
  return Boolean(sshInfo(spark).host || spark.lanIp);
}

function targetLabel(spark: SparkSnapshot): string {
  const user = sshInfo(spark).user;
  const host = spark.isLocal ? "localhost" : sshInfo(spark).host || spark.lanIp || "?";
  return user ? `${user}@${host}` : host;
}

function optimalCols(count: number): number {
  if (count <= 1) return 1;
  if (count <= 4) return 2;
  if (count <= 9) return 3;
  return 4;
}

const LAYOUT_KEY = "foxdash.terminal.layout";
const FONT_KEY = "foxdash.terminal.fontSize";

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storeValue(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode: selection still applies for this visit */
  }
}

function TerminalCard({
  spark,
  fontSize,
  sessionNonce,
  disabled,
}: {
  spark: SparkSnapshot;
  fontSize: number;
  sessionNonce: number;
  disabled: boolean;
}) {
  const { t } = useTranslation("terminal");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<InstanceType<XtermModules["Terminal"]> | null>(null);
  const fitRef = useRef<InstanceType<XtermModules["FitAddon"]> | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const wantedRef = useRef(false);
  const firstNonceRef = useRef(true);
  const [status, setStatus] = useState<TermStatus>("disconnected");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const target = targetLabel(spark);

  const fitTerm = () => {
    try {
      fitRef.current?.fit();
    } catch {
      /* container not laid out yet */
    }
  };

  const disconnect = () => {
    wantedRef.current = false;
    const ws = wsRef.current;
    wsRef.current = null;
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
    setStatus("disconnected");
  };

  const connect = async () => {
    if (wantedRef.current) return;
    wantedRef.current = true;
    setErrorMsg(null);
    setStatus("connecting");
    const container = containerRef.current;
    if (!container) return;
    let term = termRef.current;
    if (!term) {
      try {
        const { Terminal, FitAddon } = await loadXterm();
        if (!wantedRef.current) return;
        // Match the dashboard's mono stack (terminal.css); wait for the
        // font so xterm measures character width with it, not a fallback.
        try {
          await document.fonts?.load(`${fontSize}px "Geist Mono Variable"`);
        } catch {
          /* font API unavailable (tests) or load failed: fallback stack applies */
        }
        if (!wantedRef.current) return;
        term = new Terminal({
          fontSize,
          fontFamily: '"Geist Mono Variable", "Geist Mono", ui-monospace, monospace',
          cursorBlink: true,
          allowProposedApi: true,
        });
        const fit = new FitAddon();
        term.loadAddon(fit);
        term.open(container);
        termRef.current = term;
        fitRef.current = fit;
        term.onData((data) => {
          const ws = wsRef.current;
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "input", data }));
          }
        });
      } catch (err) {
        wantedRef.current = false;
        setStatus("error");
        setErrorMsg(err instanceof Error ? err.message : String(err));
        return;
      }
    }
    term.options.fontSize = fontSize;
    fitTerm();
    const ws = new WebSocket(terminalWsUrl());
    wsRef.current = ws;
    ws.onopen = () => {
      if (wsRef.current !== ws) return;
      fitTerm();
      const dims = fitRef.current?.proposeDimensions() ?? { cols: term?.cols ?? 80, rows: term?.rows ?? 24 };
      const cols = Math.min(400, Math.max(20, Math.floor(dims.cols) || 80));
      const rows = Math.min(150, Math.max(5, Math.floor(dims.rows) || 24));
      ws.send(JSON.stringify({ type: "init", sparkId: spark.id, cols, rows }));
      setStatus("connected");
      term?.focus();
    };
    ws.onmessage = (ev) => {
      if (wsRef.current !== ws) return;
      let msg: { type?: string; data?: string; message?: string; code?: number | null };
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.type === "output" && typeof msg.data === "string") {
        termRef.current?.write(msg.data);
      } else if (msg.type === "error") {
        setErrorMsg(msg.message || "error");
        termRef.current?.write(`\r\n${msg.message || "error"}\r\n`);
      } else if (msg.type === "exit") {
        termRef.current?.write(`\r\n${t("sessionEnded", { code: msg.code ?? "?" })}\r\n`);
        wantedRef.current = false;
        setStatus("disconnected");
      }
    };
    ws.onerror = () => {
      if (wsRef.current !== ws) return;
      setStatus("error");
      setErrorMsg(t("connecting"));
    };
    ws.onclose = () => {
      if (wsRef.current !== ws) return;
      wsRef.current = null;
      if (wantedRef.current) {
        wantedRef.current = false;
        setStatus((prev) => (prev === "error" ? prev : "disconnected"));
      }
    };
  };

  // Layout/font changes reconnect live shells at the new size.
  useEffect(() => {
    if (firstNonceRef.current) {
      firstNonceRef.current = false;
      return;
    }
    if (termRef.current) termRef.current.options.fontSize = fontSize;
    if (!wantedRef.current) return;
    termRef.current?.write(`\r\n${t("reconnectNotice")}\r\n`);
    const wasWanted = wantedRef.current;
    wantedRef.current = false;
    const old = wsRef.current;
    wsRef.current = null;
    try {
      old?.close();
    } catch {
      /* already closed */
    }
    if (wasWanted) void connect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionNonce]);

  // Visual fit only: the remote PTY keeps its spawn size until reconnect.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => fitTerm());
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(
    () => () => {
      wantedRef.current = false;
      try {
        wsRef.current?.close();
      } catch {
        /* already closed */
      }
      wsRef.current = null;
      try {
        termRef.current?.dispose();
      } catch {
        /* already disposed */
      }
      termRef.current = null;
    },
    []
  );

  const busy = status === "connecting";
  return (
    <section className="term-card" aria-label={spark.name}>
      <div className="term-card__head">
        <span className="term-card__title">{spark.name}</span>
        <span className="term-card__target mono" title={target}>
          {target}
        </span>
        <span className="term-card__status">
          <span
            className={`term-dot${status === "connected" ? " term-dot--on" : busy ? " term-dot--busy" : ""}`}
            aria-hidden="true"
          />
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            disabled={disabled || busy}
            onClick={() => void (wantedRef.current ? disconnect() : connect())}
          >
            {wantedRef.current ? t("disconnect") : busy ? t("connecting") : t("connect")}
          </button>
        </span>
      </div>
      <div className="term-card__body">
        <div ref={containerRef} style={{ height: "100%" }} />
        {status === "disconnected" ? (
          <p className="term-card__placeholder">{t("notConnected", { target })}</p>
        ) : null}
      </div>
      {errorMsg && status === "error" ? (
        <p className="term-card__error" role="alert">
          {errorMsg}
        </p>
      ) : null}
    </section>
  );
}

export function TerminalPage({ sparks }: { sparks: SparkSnapshot[] }) {
  const { t } = useTranslation("terminal");
  const [role, setRole] = useState<AuthRole | null>(() => getRole());
  const [layout, setLayout] = useState<string>(() => readStored(LAYOUT_KEY) ?? "auto");
  const [fontSize, setFontSize] = useState<number>(() => {
    const v = Number(readStored(FONT_KEY));
    return v === 11 || v === 13 || v === 15 ? v : 13;
  });
  const [sessionNonce, setSessionNonce] = useState(0);

  useEffect(() => onRoleChange(() => setRole(getRole())), []);

  const eligible = useMemo(() => sparks.filter(terminalEligible), [sparks]);
  const cols = layout === "auto" ? optimalCols(eligible.length) : Number(layout) || 1;
  const readOnly = role === "readonly";

  const bumpSessions = () => setSessionNonce((n) => n + 1);

  return (
    <div className="term-page">
      <header className="page-head">
        <div>
          <h1>{t("title")}</h1>
          <p className="page-head__sub">{t("subtitle")}</p>
        </div>
      </header>

      {readOnly ? <PanelState kind="error" message={t("adminOnly")} /> : null}

      <div className="term-controls">
        <label className="term-field">
          <span className="eyebrow">{t("layout")}</span>
          <select
            value={layout}
            aria-label={t("layout")}
            onChange={(e) => {
              setLayout(e.target.value);
              storeValue(LAYOUT_KEY, e.target.value);
              bumpSessions();
            }}
          >
            <option value="auto">{t("colsAuto")}</option>
            <option value="1">1</option>
            <option value="2">2</option>
            <option value="3">3</option>
            <option value="4">4</option>
          </select>
        </label>
        <label className="term-field">
          <span className="eyebrow">{t("fontSize")}</span>
          <select
            value={fontSize}
            aria-label={t("fontSize")}
            onChange={(e) => {
              const v = Number(e.target.value);
              setFontSize(v);
              storeValue(FONT_KEY, String(v));
              bumpSessions();
            }}
          >
            <option value={11}>{t("fontSmall")}</option>
            <option value={13}>{t("fontDefault")}</option>
            <option value={15}>{t("fontLarge")}</option>
          </select>
        </label>
        <span className="term-hint">{t("resizeHint")}</span>
      </div>

      {eligible.length === 0 ? (
        <PanelState kind="empty" title={t("noNodes")} />
      ) : (
        <div
          className="term-grid"
          style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
        >
          {eligible.map((spark) => (
            <TerminalCard
              key={spark.id}
              spark={spark}
              fontSize={fontSize}
              sessionNonce={sessionNonce}
              disabled={readOnly}
            />
          ))}
        </div>
      )}
    </div>
  );
}
