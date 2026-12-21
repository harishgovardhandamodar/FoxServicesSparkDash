---
title: "Deploying the DSpark 2-node recipe: HOME, page cache, coordinated restart"
author: FoxServices
date: 2026-12-21
branch: main
id: l-4cd689ec
scope: repo
status: active
src: agent
touches:
  - server/collectors/ClusterRecipes.js
---

## Decided
Deploy/restart the two DSpark ranks together (stop both, start worker, start rank0 seconds later). Set HOME to the host user's home in local nsenter execs (ClusterRecipes defaultExecOnNode). Drop page cache or allocate-touch memory on each node before starting containers so vLLM's startup memory check sees the headroom.

## Tried and ruled out
- Staggered/single-side restarts: once one rank restarts alone, the survivor stays in the dead TCPStore process group forever (heartbeat broken-pipe), and every later boot dies at wait_for_ready/NCCL join. TP groups cannot rejoin.
- trust in MemAvailable: vLLM's init check uses torch.cuda.mem_get_info().free, which on GB10 tracks MemFree EXCLUDING page cache (~26-31 GiB here). A node can show 107G MemAvailable yet fail the 0.80-utilization check (needs 97.3 GiB free) until caches are dropped (echo 3 > drop_caches as root, or a touch-and-release 100GB allocator where sudo is unavailable).
- Container HOME=/root leaking through nsenter: deploy paths and the compose HF_CACHE mount (/home/fox/.cache/huggingface) resolved under /root, so the encoding file was 'not found' and the vision-exp hotfix FATALed on drift.

## Watch out
Resident Ollama models on Spark-0 (qwen4:35b ~27 GiB, reloaded by the user's agent) single-handedly fail the worker init check; they were unloaded and the user stopped the ollama service for the deploy window. Both ranks must also agree on GPU_MEMORY_UTILIZATION. Live proof: https://github.com/MiaAI-Lab/DeepSeek-v4-Flash-DSpark-2x-DGX-Spark compose (image ghcr.io/anemll/dspark-vllm-gx10:0.1.1), served model deepseek-v4-flash-vision-exp on rank0 :8888.
