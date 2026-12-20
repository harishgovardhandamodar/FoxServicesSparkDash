import { useEffect, useRef, useState, useCallback } from "react";
import type { AlertInstance, SparkSnapshot, WsSnapshot } from "../api/types";
import { ingestSnapshots } from "./metricsStore";
import { initialActiveId } from "../constants";
import { credentialKey, fetchAuthStatus, getToken, onTokenChange, reportAuthRequired } from "../api/authToken";

export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_CAP_MS = 30_000;

/** Exponential reconnect delay with ±25% jitter; never exceeds the cap. */
export function reconnectDelay(attempt: number, random: number = Math.random()): number {
  const exp = Math.max(0, Math.floor(attempt));
  const raw = Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * 2 ** exp);
  const r = Number.isFinite(random) ? Math.min(1, Math.max(0, random)) : 0.5;
  const jittered = raw * (0.75 + r * 0.5);
  return Math.min(RECONNECT_CAP_MS, Math.max(0, Math.round(jittered)));
}

/** Built per connect so a token saved from the dialog is used on the next socket. */
function wsUrl(): string {
  const token = getToken();
  return `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws${token ? `?token=${encodeURIComponent(token)}` : ""}`;
}

/**
 * useSnapshot — connects to the WebSocket and exposes live spark data.
 * Returns { sparks, activeId, setActiveId, activeSpark, connected }.
 */
export function useSnapshot() {
  const [sparks, setSparks] = useState<SparkSnapshot[]>([]);
  const [connected, setConnected] = useState(false);
  const [lastValidSnapshotAt, setLastValidSnapshotAt] = useState<number | null>(null);
  const [snapshotGeneratedAt, setSnapshotGeneratedAt] = useState<number | null>(null);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [refreshInterval, setRefreshInterval] = useState<number | null>(null);
  /** The server's firing alerts; null while it sends none (alert notifications off). */
  const [serverAlerts, setServerAlerts] = useState<AlertInstance[] | null>(null);
  const [activeId, setActiveId] = useState<string | null>(initialActiveId);
  /** Browser connectivity and the scheduled reconnect deadline, surfaced in the freshness strip. */
  const [browserOnline, setBrowserOnline] = useState(() => typeof navigator === "undefined" || navigator.onLine !== false);
  const [nextRetryAt, setNextRetryAt] = useState<number | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reconnectAttempt = useRef(0);
  /** When false, onclose must not schedule reconnect (unmount / intentional close). */
  const shouldReconnect = useRef(true);
  /** Token value whose rejection we already checked, so a refused socket asks once, not every retry. */
  const authCheckedFor = useRef<string | null>(null);

  // A browser cannot see why an upgrade was refused — it just gets a close.
  // When a socket dies before its first snapshot, ask the server whether the
  // token is the reason, and if so let the app prompt for one.
  const checkAuthAfterRefusal = useCallback(() => {
    const token = getToken();
    const key = credentialKey();
    if (authCheckedFor.current === key) return;
    authCheckedFor.current = key;
    fetchAuthStatus(token)
      .then((status) => {
        if (!shouldReconnect.current || credentialKey() !== key) return;
        if (status.tokenRequired && !status.authenticated) reportAuthRequired();
      })
      .catch(() => {
        // Server unreachable (or restarting): check again on the next refusal.
        authCheckedFor.current = null;
      });
  }, []);

  // ─── Connect ─────────────────────────────────────────────
  const connect = useCallback(() => {
    if (!shouldReconnect.current) return;

    const state = wsRef.current?.readyState;
    // Avoid duplicate sockets while OPEN or still CONNECTING
    if (state === WebSocket.OPEN || state === WebSocket.CONNECTING) return;

    const ws = new WebSocket(wsUrl());
    wsRef.current = ws;
    let receivedSnapshot = false;

    ws.onopen = () => {
      // A socket alone is not healthy; wait for one valid snapshot.
      setConnected(false);
      console.log("[ws] connected");
    };

    ws.onmessage = (ev) => {
      try {
        const msg: WsSnapshot = JSON.parse(ev.data);
        if (msg.type === "snapshot" && Array.isArray(msg.sparks)) {
          const receivedAt = Date.now();
          // Feed the central history store (8b) before notifying React state.
          ingestSnapshots(msg.sparks, msg.generatedAt ?? receivedAt);
          setSparks(msg.sparks);
          setConnected(true);
          receivedSnapshot = true;
          authCheckedFor.current = null;
          reconnectAttempt.current = 0;
          setNextRetryAt(null);
          setBrowserOnline(true);
          setLastValidSnapshotAt(receivedAt);
          setSnapshotGeneratedAt(
            Number.isFinite(msg.generatedAt) ? Number(msg.generatedAt) : null
          );
          setRefreshInterval(
            Number.isFinite(msg.refreshInterval) ? Number(msg.refreshInterval) : null
          );
          setServerAlerts(Array.isArray(msg.alerts?.active) ? msg.alerts.active : null);
          setSnapshotError(null);
        } else {
          setSnapshotError("The server sent an invalid telemetry payload.");
        }
      } catch {
        setSnapshotError("The server sent malformed telemetry data.");
      }
    };

    ws.onclose = () => {
      setConnected(false);
      wsRef.current = null;
      if (!shouldReconnect.current) return;
      if (!receivedSnapshot) checkAuthAfterRefusal();
      // The browser is offline: wait for the `online` event instead of retrying into a dead network.
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        setNextRetryAt(null);
        return;
      }
      const attempt = reconnectAttempt.current;
      reconnectAttempt.current += 1;
      const delay = reconnectDelay(attempt);
      setNextRetryAt(Date.now() + delay);
      reconnectTimer.current = setTimeout(() => {
        setNextRetryAt(null);
        connect();
      }, delay);
    };

    ws.onerror = () => {
      ws.close();
    };
  }, [checkAuthAfterRefusal]);

  /** Drop the current socket without scheduling the usual delayed reconnect. */
  const disposeSocket = useCallback(() => {
    clearTimeout(reconnectTimer.current);
    const ws = wsRef.current;
    if (ws) {
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;
      ws.close();
    }
    wsRef.current = null;
  }, []);

  // ─── Lifecycle ───────────────────────────────────────────
  useEffect(() => {
    shouldReconnect.current = true;
    connect();
    const onOffline = () => {
      setBrowserOnline(false);
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = undefined;
      setNextRetryAt(null);
      disposeSocket();
      setConnected(false);
    };
    const onOnline = () => {
      setBrowserOnline(true);
      reconnectAttempt.current = 0;
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = undefined;
      setNextRetryAt(null);
      connect();
    };
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      shouldReconnect.current = false;
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
      clearTimeout(reconnectTimer.current);
      disposeSocket();
    };
  }, [connect, disposeSocket]);

  // A new (or cleared) token takes effect immediately: reconnect with it.
  useEffect(
    () =>
      onTokenChange(() => {
        authCheckedFor.current = null;
        reconnectAttempt.current = 0;
        setNextRetryAt(null);
        clearTimeout(reconnectTimer.current);
        reconnectTimer.current = undefined;
        disposeSocket();
        connect();
      }),
    [connect, disposeSocket]
  );

  // ─── Derived state ──────────────────────────────────────
  const activeSpark = sparks.find((s) => s.id === activeId) || null;

  return {
    sparks,
    connected,
    activeId,
    setActiveId,
    activeSpark,
    lastValidSnapshotAt,
    snapshotGeneratedAt,
    snapshotError,
    refreshInterval,
    serverAlerts,
    browserOnline,
    nextRetryAt,
  };
}
