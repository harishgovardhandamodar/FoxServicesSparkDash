/**
 * Terminal sessions: WS init spawns a shell, input round-trips, readonly
 * principals and the env kill-switch are refused, and the remote spawn
 * spec forces its own -tt connection. The spawn is injected (a real
 * `cat` process) so the test needs no SSH server.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import http from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { WebSocket } from "ws";
import { registerTerminalWebSocketServer, terminalSpawnSpec } from "../terminalSessions.js";

const PASSWD = "tester:x:1000:1000:Test:/home/tester:/bin/bash\n";
const localCtx = () => ({ currentUid: 1000, passwdText: PASSWD, mntNs: null });

const localSpark = () => ({
  id: "local-1",
  name: "Local",
  kind: "spark",
  isLocal: true,
  ssh: { host: "", user: "tester", auth: "key", port: 22 },
});

async function setup(t, { role = "admin", env = {}, spawnImpl, spark = localSpark() } = {}) {
  const server = http.createServer();
  const events = [];
  const terminal = registerTerminalWebSocketServer({
    getSpark: (id) => (id === spark.id ? spark : null),
    recordEvent: (e) => events.push(e),
    spawnImpl: spawnImpl ?? ((file, args, opts) => spawn("cat", [], opts)),
    env,
    authenticate: () => ({ ok: true, role }),
    authorizeUpgrade: () => true,
    localContext: localCtx,
  });
  server.on("upgrade", (req, socket, head) => terminal.handleUpgrade(req, socket, head));
  t.after(() => terminal.closeAll());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `ws://127.0.0.1:${server.address().port}/ws-terminal`, events };
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

function nextMessage(ws, type, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout waiting for " + type)), timeoutMs);
    const onMsg = (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg.type === type) {
        clearTimeout(timer);
        ws.off("message", onMsg);
        resolve(msg);
      }
    };
    ws.on("message", onMsg);
  });
}

test("init spawns the shell and input round-trips as output", async (t) => {
  const { url, events } = await setup(t, {
    spawnImpl: (file, args, opts) => {
      assert.ok([file, ...args].join(" ").includes("script"), "local shell runs inside script");
      return spawn("cat", [], opts);
    },
  });
  const ws = await connect(url);
  t.after(() => ws.close());
  ws.send(JSON.stringify({ type: "init", sparkId: "local-1", cols: 100, rows: 30 }));
  const first = nextMessage(ws, "output");
  ws.send(JSON.stringify({ type: "input", data: "hello terminal\n" }));
  const msg = await first;
  assert.match(msg.data, /hello terminal/);
  assert.ok(events.some((e) => e.type === "terminal.session.opened" && e.sparkId === "local-1"));
});

test("readonly principals are refused before any init", async (t) => {
  const { url } = await setup(t, { role: "readonly" });
  const ws = await connect(url);
  const closed = once(ws, "close");
  ws.send(JSON.stringify({ type: "init", sparkId: "local-1", cols: 80, rows: 24 }));
  const [code] = await closed;
  assert.equal(code, 4403);
});

test("FOXDASH_TERMINAL_ENABLED=0 refuses the upgrade", async (t) => {
  const { url } = await setup(t, { env: { FOXDASH_TERMINAL_ENABLED: "0" } });
  const ws = new WebSocket(url);
  const err = once(ws, "error");
  await err;
  assert.match(ws.readyState === WebSocket.CLOSED ? "closed" : "open", /closed/);
});

test("remote spawn spec forces its own -tt ssh connection without a multiplex master", () => {
  const spark = {
    id: "remote-1",
    name: "Remote",
    kind: "spark",
    isLocal: false,
    ssh: { host: "192.168.1.63", user: "fox", auth: "key", port: 22 },
  };
  const spec = terminalSpawnSpec(spark, { cols: 132, rows: 43 }, {});
  const joined = [spec.file, ...spec.args].join(" ");
  assert.match(joined, /-tt/);
  assert.ok(spec.args.includes("ControlMaster=no"), "terminal must not ride the multiplex master");
  assert.match(joined, /stty cols 132 rows 43/);
  assert.ok(!joined.includes("secret"), "spawn argv must not carry credentials");
});

test("local spawn spec refuses a root shell and an unknown user", () => {
  const spark = localSpark();
  assert.throws(
    () => terminalSpawnSpec(spark, { cols: 80, rows: 24 }, { currentUid: 0, passwdText: PASSWD.replace("1000", "0"), mntNs: null }),
    /Refusing to open a terminal as root/
  );
  assert.throws(
    () => terminalSpawnSpec(spark, { cols: 80, rows: 24 }, { currentUid: 1000, passwdText: "", mntNs: null }),
    /was not found in the host passwd/
  );
  const nas = { ...spark, kind: "nas" };
  assert.throws(() => terminalSpawnSpec(nas, {}, localCtx()), /not available on NAS/);
});
