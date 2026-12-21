---
title: Two ws servers on one http server corrupt each other
author: FoxServices
date: 2026-12-21
branch: main
id: l-35d71e96
scope: repo
status: active
src: agent
touches:
  - server/index.js
---

Adding a second WebSocketServer({ server, path }) to server/index.js (for /ws-terminal) silently broke the existing /ws snapshot socket: clients got the first frame, then 'Invalid WebSocket frame: RSV1 must be clear'. Cause: ws's handleUpgrade writes abortHandshake(socket, 400) when shouldHandle is false, and BOTH servers' upgrade listeners fire for every upgrade — the non-matching server writes a 400 response onto the matching server's freshly upgraded socket. Fix: both servers run noServer:true behind one explicit server.on('upgrade') router that dispatches by pathname, and handleUpgrade must be given a callback that emits 'connection' (completeUpgrade ends with cb(ws, req); the {server} mode supplies it internally, noServer does not). Verified: snapshot client receives repeated frames again, terminal sessions work live on local (script PTY as host user) and remote (ssh -tt) units.
