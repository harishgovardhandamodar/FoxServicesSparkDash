---
title: "Remote Docker discovery needs the socket API, not docker ps"
author: FoxServices
date: 2026-12-21
branch: main
id: l-2f6128ae
scope: repo
status: active
src: agent
touches:
  - server/collectors/PodmanVllm.js
---

## Decided
Remote units discover Docker LLM containers via curl --unix-socket /var/run/docker.sock over SSH in listVllmContainers (PodmanVllm.js), falling back from all=true to all=false. Local units keep the mounted-socket and Podman CLI paths.

## Tried and ruled out
Docker CLI discovery (docker ps -a --format json over SSH): on spark-0 the CLI fails entirely with 'rw layer snapshot not found for container 176bbf8...' from one broken container record, while the daemon socket API (containers/json?all=true and per-container inspect) answers fine. The broken record is a daemon-state issue on that unit (container 176bbf8fe207..., an nvidia-smi one-shot from 2026-12-11); docker inspect of it still works, only ps traversal fails.

## Watch out
fox is in the docker group on spark-0 and the socket is group-writable, so socket reads work as the dashboard SSH user. Docker discovery for remote units is gated on the Podman CLI finding no LLM containers first (entries.length === 0), so a Podman-healthy unit never probes Docker.
