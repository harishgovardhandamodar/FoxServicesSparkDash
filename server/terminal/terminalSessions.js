/**
 * Interactive terminal sessions over WebSocket (/ws-terminal).
 *
 * One shell per session: `ssh -tt` for remote units (through the same
 * sshCommandSpec the collectors use, but on its own non-multiplexed
 * connection), and the host user's interactive shell inside a `script`
 * PTY for the local unit — dropped to that user via setpriv/nsenter,
 * never run as the dashboard's root. Windows units get their default
 * SSH shell. The remote PTY size is set at spawn time (a wrapped
 * `stty cols/rows; exec <shell> -i`); resizing a live session is not
 * supported — the client reconnects at a new size instead.
 *
 * Gates: the upgrade must pass the dashboard auth like /ws, and only an
 * administrator principal may hold a shell (a read-only token never
 * gets one). FOXDASH_TERMINAL_ENABLED=0 disables the feature outright.
 * NAS units are refused: they are read-only end to end by design.
 *
 * Protocol (JSON messages): client sends {type:"init", sparkId, cols,
 * rows} first, then {type:"input", data}; server replies
 * {type:"output", data}, {type:"error", message}, {type:"exit", code}.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { WebSocketServer } from "ws";
import { authorizeUpgrade as defaultAuthorizeUpgrade, authenticate as defaultAuthenticate } from "../auth.js";
import { HOST_PATHS } from "../config.js";
import { sshCommandSpec } from "../collectors/ssh.js";

export const TERMINAL_PATH = "/ws-terminal";
const MAX_SESSIONS = 8;
const INIT_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 2_000;

function clampDim(value, fallback, min, max) {
  const n = Number(value);
  return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/** One /etc/passwd-style line → identity, or null. Never throws. */
export function parsePasswdEntry(passwdText, user) {
  if (typeof passwdText !== "string" || !user) return null;
  for (const line of passwdText.split("\n")) {
    const p = line.split(":");
    if (p.length >= 7 && p[0] === user) {
      const uid = Number(p[2]);
      const gid = Number(p[3]);
      if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid < 0 || gid < 0) return null;
      return { uid, gid, home: p[5] || `/home/${user}`, shell: p[6] || "/bin/bash" };
    }
  }
  return null;
}

function hostPasswdText(mntNs) {
  try {
    return fs.readFileSync(mntNs ? path.join(HOST_PATHS.ROOT, "etc", "passwd") : "/etc/passwd", "utf8");
  } catch {
    return "";
  }
}

function hostMountNs() {
  try {
    const ns = path.join(HOST_PATHS.PROC, "1", "ns", "mnt");
    return fs.existsSync(ns) ? ns : null;
  } catch {
    return null;
  }
}

/**
 * How to spawn this unit's interactive shell. Pure given its inputs
 * (passwd text / mount namespace / current uid are parameters), exported
 * for tests. Throws a short, user-facing Error when no shell may run.
 */
export function terminalSpawnSpec(spark, { cols, rows } = {}, { currentUid = -1, passwdText = "", mntNs = null } = {}) {
  const width = clampDim(cols, 80, 20, 400);
  const height = clampDim(rows, 24, 5, 150);
  if (!spark) throw new Error("Unknown unit");
  if (spark.kind === "nas") throw new Error("Terminal access is not available on NAS units (read-only by design)");

  if (!spark.isLocal) {
    if (spark.platform === "windows") {
      const spec = sshCommandSpec(spark, { extraSshArgs: ["-tt"], remoteArgv: [], multiplex: false });
      return { file: spec.file, args: spec.args, env: { ...spec.env, TERM: "xterm-256color" } };
    }
    const remoteCmd = `'stty cols ${width} rows ${height} 2>/dev/null; exec "\${SHELL:-/bin/bash}" -i'`;
    const spec = sshCommandSpec(spark, {
      extraSshArgs: ["-tt"],
      remoteArgv: ["sh", "-c", remoteCmd],
      multiplex: false,
    });
    return { file: spec.file, args: spec.args, env: { ...spec.env, TERM: "xterm-256color" } };
  }

  // Local unit: interactive shell as the host user inside a script PTY.
  const user = spark.ssh?.user;
  const ident = parsePasswdEntry(passwdText, user);
  if (!ident) {
    throw new Error(`Cannot open a terminal: SSH user ${user ? `"${user}"` : "(not set)"} was not found in the host passwd file`);
  }
  if (ident.uid === 0) throw new Error("Refusing to open a terminal as root; configure a non-root SSH user for this unit");
  const isRoot = currentUid === 0;
  if (!isRoot && currentUid !== ident.uid) {
    throw new Error(`Cannot switch to user "${user}" (uid ${ident.uid}) from uid ${currentUid}; refusing to open a terminal as the wrong user`);
  }
  const shell = /^\/[A-Za-z0-9_/.\-]+$/.test(ident.shell) ? ident.shell : "/bin/bash";
  const inner = `stty cols ${width} rows ${height} 2>/dev/null; exec ${shell} -i`;
  const scriptArgs = ["-qec", inner, "/dev/null"];
  const env = {
    PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: ident.home,
    USER: user,
    LOGNAME: user,
    TERM: "xterm-256color",
  };
  if (!isRoot) return { file: "script", args: scriptArgs, env };
  const setprivArgs = ["setpriv", `--reuid=${ident.uid}`, `--regid=${ident.gid}`, "--init-groups", "--", "script", ...scriptArgs];
  return {
    file: mntNs ? "nsenter" : "setpriv",
    args: mntNs ? [`--mount=${mntNs}`, "--", ...setprivArgs] : setprivArgs,
    env,
  };
}

/**
 * Create the terminal WebSocketServer. It runs in `noServer` mode: the
 * caller owns the HTTP server's single 'upgrade' listener and routes
 * /ws-terminal here via the returned `handleUpgrade`. (Two servers with
 * `{ server, path }` corrupt each other — the non-matching one's
 * handleUpgrade writes a 400 abort onto the matching one's socket.)
 */
export function registerTerminalWebSocketServer({
  getSpark,
  recordEvent = () => {},
  spawnImpl = spawn,
  env = process.env,
  logger = console,
  maxSessions = MAX_SESSIONS,
  authenticate = defaultAuthenticate,
  authorizeUpgrade = defaultAuthorizeUpgrade,
  localContext = null,
} = {}) {
  const enabled = () => env.FOXDASH_TERMINAL_ENABLED !== "0";
  const live = new Set();

  const wss = new WebSocketServer({
    noServer: true,
    path: TERMINAL_PATH,
    maxPayload: 64 * 1024,
    verifyClient: ({ req }, done) => done(enabled() && authorizeUpgrade(req)),
  });

  wss.on("error", (err) => logger.error?.(`[terminal] server error: ${err?.message}`));

  wss.on("connection", (ws, req) => {
    const auth = authenticate(req);
    if (!auth.ok) return ws.close(4401, "unauthenticated");
    if (auth.role === "readonly") return ws.close(4403, "Terminal requires an administrator token");
    if (live.size >= maxSessions) return ws.close(4408, "too many terminal sessions");

    let child = null;
    let spark = null;
    let opened = false;
    const send = (obj) => {
      if (ws.readyState === 1) ws.send(JSON.stringify(obj));
    };
    const killChild = () => {
      if (!child) return;
      const target = child;
      child = null;
      try { target.kill("SIGTERM"); } catch { /* already gone */ }
      const timer = setTimeout(() => { try { target.kill("SIGKILL"); } catch { /* already gone */ } }, KILL_GRACE_MS);
      timer.unref?.();
      target.once?.("exit", () => clearTimeout(timer));
    };

    const initTimer = setTimeout(() => {
      if (!opened) ws.close(4408, "init timeout");
    }, INIT_TIMEOUT_MS);
    initTimer.unref?.();

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!opened) {
        if (msg?.type !== "init") return ws.close(4400, "expected init");
        clearTimeout(initTimer);
        spark = getSpark?.(String(msg.sparkId || ""));
        if (!spark) {
          send({ type: "error", message: "Unit not found" });
          return ws.close(4404, "unknown unit");
        }
        let spec;
        try {
          const ctx =
            localContext?.(spark) ??
            (() => {
              const mntNs = spark.isLocal ? hostMountNs() : null;
              return {
                currentUid: typeof process.getuid === "function" ? process.getuid() : -1,
                passwdText: spark.isLocal ? hostPasswdText(mntNs) : "",
                mntNs,
              };
            })();
          spec = terminalSpawnSpec(spark, { cols: msg.cols, rows: msg.rows }, ctx);
        } catch (error) {
          send({ type: "error", message: error?.message || "Cannot open a terminal" });
          return ws.close(1011, "spawn refused");
        }
        try {
          child = spawnImpl(spec.file, spec.args, { env: spec.env, stdio: ["pipe", "pipe", "pipe"] });
        } catch (error) {
          send({ type: "error", message: `Could not start the shell (${error?.code || error?.message || "spawn failed"})` });
          return ws.close(1011, "spawn failed");
        }
        opened = true;
        live.add(ws);
        recordEvent({
          type: "terminal.session.opened",
          severity: "info",
          message: `Terminal opened on ${spark.name || spark.id}`,
          sparkId: spark.id,
          sparkName: spark.name || spark.id,
        });
        const decoder = new StringDecoder("utf8");
        child.stdout?.on("data", (chunk) => send({ type: "output", data: decoder.write(chunk) }));
        child.stderr?.on("data", (chunk) => send({ type: "output", data: decoder.write(chunk) }));
        child.on("error", (error) => {
          send({ type: "error", message: `Shell failed to start (${error?.code || error?.message || "error"})` });
          ws.close(1011, "shell error");
        });
        child.on("exit", (code, signal) => {
          // Harmless if we killed it for a disconnect: send() no-ops on a closed socket.
          send({ type: "exit", code: code ?? null, signal: signal ?? null });
          try { ws.close(1000, "shell exited"); } catch { /* already closed */ }
        });
        return;
      }
      if (msg?.type === "input" && child && !child.stdin.destroyed) {
        try {
          child.stdin.write(String(msg.data ?? "").slice(0, 64 * 1024));
        } catch {
          /* shell went away */
        }
      }
      // "resize" is accepted and ignored in v1: the PTY size is fixed at
      // spawn; the client reconnects at a new size when its layout changes.
    });

    ws.on("close", () => {
      clearTimeout(initTimer);
      if (live.delete(ws) && spark) {
        recordEvent({
          type: "terminal.session.closed",
          severity: "info",
          message: `Terminal closed on ${spark.name || spark.id}`,
          sparkId: spark.id,
          sparkName: spark.name || spark.id,
        });
      }
      killChild();
    });
    ws.on("error", () => {
      clearTimeout(initTimer);
      killChild();
    });
  });

  return {
    wss,
    // handleUpgrade requires a callback that emits 'connection' (the
    // { server } mode passes one internally; noServer mode does not).
    handleUpgrade: (req, socket, head) =>
      wss.handleUpgrade(req, socket, head, (ws, req2) => wss.emit("connection", ws, req2)),
    activeCount: () => live.size,
    closeAll() {
      for (const ws of [...wss.clients]) {
        try { ws.close(1001, "dashboard shutting down"); } catch { /* already closed */ }
      }
    },
  };
}
