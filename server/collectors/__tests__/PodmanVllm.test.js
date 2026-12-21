import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTAINER_REF_RE,
  apiRowToPsRow,
  dockerRowToPsRow,
  containerKind,
  looksLikeOllama,
  commandFlag,
  extractVllmArgs,
  findVllmContainer,
  labelsOf,
  listVllmContainers,
  looksLikeVllm,
  normalizeContainer,
  parseInspectPorts,
  parsePodmanJson,
  parsePsPorts,
  pickServedPort,
  probeContainer,
  probeModels,
  resolvePodmanBenchTarget,
  runPodman,
  shellQuote,
} from "../PodmanVllm.js";

const PS_ROW = {
  Id: "abc123def4567890",
  Names: ["/vllm-qwen"],
  Image: "docker.io/vllm/vllm-openai:latest",
  State: "running",
  Status: "Up 2 hours",
  Ports: [
    { host_ip: "0.0.0.0", container_port: 8000, host_port: "8001", protocol: "tcp" },
  ],
  Labels: { "ai.foxdash.bench": "vllm" },
};

const INSPECT_DOC = {
  Id: "abc123def4567890",
  Name: "/vllm-qwen",
  Config: {
    Image: "docker.io/vllm/vllm-openai:latest",
    Cmd: [
      "--model",
      "Qwen/Qwen3-8B",
      "--served-model-name",
      "qwen3-8b",
      "--max-model-len",
      "32768",
    ],
    Env: [],
    Labels: {},
  },
  HostConfig: {
    NetworkMode: "bridge",
    PortBindings: { "8000/tcp": [{ HostIp: "0.0.0.0", HostPort: "8001" }] },
  },
  NetworkSettings: {
    Ports: { "8000/tcp": [{ HostIp: "0.0.0.0", HostPort: "8001" }] },
  },
};

function fakeExec({ ps = "", inspect = "" } = {}) {
  return async ({ args }) => {
    if (args[0] === "ps") return ps;
    if (args[0] === "inspect") return inspect;
    throw new Error(`unexpected podman ${args.join(" ")}`);
  };
}

test("parsePodmanJson accepts arrays, JSON lines and a single object", () => {
  assert.equal(parsePodmanJson('[{"Id":"a"},{"Id":"b"}]').length, 2);
  assert.equal(parsePodmanJson('{"Id":"a"}\n{"Id":"b"}\n').length, 2);
  assert.equal(parsePodmanJson('{"Id":"a"}').length, 1);
  assert.equal(parsePodmanJson("warning: something\n").length, 0);
  assert.equal(parsePodmanJson("").length, 0);
});

test("looksLikeVllm detects vLLM images, commands and the explicit label", () => {
  assert.equal(looksLikeVllm({ Image: "docker.io/vllm/vllm-openai:latest" }), true);
  assert.equal(
    looksLikeVllm({ Image: "custom:latest", Command: ["python3", "-m", "vllm.entrypoints.openai.api_server"] }),
    true
  );
  assert.equal(
    looksLikeVllm({
      Image: "custom:latest",
      Command: "serve --model Qwen/Qwen3-8B",
      Labels: { "ai.foxdash.bench": "vllm" },
    }),
    true
  );
  assert.equal(looksLikeVllm({ Image: "nginx:latest" }), false);
});

test("labelsOf reads both object and k=v array forms", () => {
  assert.deepEqual(labelsOf({ a: "1", b: 2 }), { a: "1", b: "2" });
  assert.deepEqual(labelsOf(["a=1", "b=two=three", "broken"]), {
    a: "1",
    b: "two=three",
  });
  assert.deepEqual(labelsOf(null), {});
});

test("parsePsPorts reads the human port strings older Podman prints", () => {
  assert.deepEqual(parsePsPorts("0.0.0.0:8000->8000/tcp"), [
    { containerPort: 8000, hostPort: 8000, hostIp: "", protocol: "tcp" },
  ]);
  assert.deepEqual(parsePsPorts("8000/tcp"), [
    { containerPort: 8000, hostPort: null, hostIp: "", protocol: "tcp" },
  ]);
  assert.deepEqual(parsePsPorts("[::]:8080->80/tcp"), [
    { containerPort: 80, hostPort: 8080, hostIp: "", protocol: "tcp" },
  ]);
  assert.deepEqual(parsePsPorts(""), []);
});

test("parseInspectPorts reads NetworkSettings and HostConfig bindings", () => {
  const ports = parseInspectPorts(INSPECT_DOC);
  assert.ok(
    ports.some((p) => p.containerPort === 8000 && p.hostPort === 8001 && p.protocol === "tcp")
  );
  assert.deepEqual(
    parseInspectPorts({ NetworkSettings: { Ports: { "9000/tcp": null } } }),
    [{ containerPort: 9000, hostPort: null, hostIp: "", protocol: "tcp" }]
  );
  assert.deepEqual(parseInspectPorts(null), []);
});

test("pickServedPort prefers published 8000, then any TCP, then host networking", () => {
  const preferred = pickServedPort([
    { containerPort: 9000, hostPort: 9000, hostIp: "", protocol: "tcp" },
    { containerPort: 8000, hostPort: 8001, hostIp: "", protocol: "tcp" },
  ]);
  assert.deepEqual(preferred, { containerPort: 8000, hostPort: 8001, hostIp: "" });

  const anyTcp = pickServedPort([
    { containerPort: 9000, hostPort: 9001, hostIp: "127.0.0.1", protocol: "tcp" },
  ]);
  assert.deepEqual(anyTcp, { containerPort: 9000, hostPort: 9001, hostIp: "127.0.0.1" });

  assert.deepEqual(
    pickServedPort([], { hostNetwork: true, containerPort: 8000 }),
    { containerPort: 8000, hostPort: 8000, hostIp: "" }
  );
  assert.equal(pickServedPort([]), null);
});

test("commandFlag reads spaced, quoted and --flag=value forms", () => {
  assert.equal(commandFlag("--model Qwen/Qwen3-8B", "--model"), "Qwen/Qwen3-8B");
  assert.equal(commandFlag('--model "Qwen/Qwen3 8B"', "--model"), "Qwen/Qwen3 8B");
  assert.equal(commandFlag("--model=Qwen/Qwen3-8B", "--model"), "Qwen/Qwen3-8B");
  assert.equal(commandFlag("--max-model-len 32768", "--model"), null);
});

test("extractVllmArgs reads the model, served name, context and port", () => {
  const args = extractVllmArgs({
    command:
      "--model Qwen/Qwen3-8B --served-model-name qwen3-8b --max-model-len 32768 --port 8000",
    env: [],
  });
  assert.deepEqual(args, {
    model: "Qwen/Qwen3-8B",
    servedModelName: "qwen3-8b",
    maxModelLen: 32768,
    containerPort: 8000,
  });

  const fromEnv = extractVllmArgs({
    command: "",
    env: ["MODEL=meta-llama/Llama-3.1-8B", "VLLM_PORT=8080", "MAX_MODEL_LEN=8192"],
  });
  assert.equal(fromEnv.model, "meta-llama/Llama-3.1-8B");
  assert.equal(fromEnv.containerPort, 8080);
  assert.equal(fromEnv.maxModelLen, 8192);
});

test("normalizeContainer merges ps and inspect into one benchmark target", () => {
  const container = normalizeContainer(PS_ROW, INSPECT_DOC);
  assert.equal(container.id, "abc123def4567890");
  assert.equal(container.shortId, "abc123def456");
  assert.equal(container.name, "vllm-qwen");
  assert.equal(container.running, true);
  assert.equal(container.model, "Qwen/Qwen3-8B");
  assert.equal(container.servedModel, "qwen3-8b");
  assert.equal(container.contextLength, 32768);
  assert.equal(container.containerPort, 8000);
  assert.equal(container.hostPort, 8001);
  assert.deepEqual(container.labels, { "ai.foxdash.bench": "vllm" });
});

test("listVllmContainers filters to vLLM and does not probe when asked not to", async () => {
  let fetches = 0;
  const result = await listVllmContainers(
    { id: "s1", name: "spark", isLocal: true },
    {
      exec: fakeExec({
        ps: JSON.stringify([
          PS_ROW,
          { Id: "plain", Names: ["nginx"], Image: "nginx:latest", State: "running" },
        ]),
        inspect: JSON.stringify([INSPECT_DOC]),
      }),
      probe: false,
      fetchImpl: async () => {
        fetches += 1;
        throw new Error("no probe expected");
      },
    }
  );
  assert.equal(result.available, true);
  assert.equal(result.containers.length, 1);
  assert.equal(result.containers[0].name, "vllm-qwen");
  assert.equal(fetches, 0);
});

test("listVllmContainers reports Podman being unavailable without throwing", async () => {
  const result = await listVllmContainers(
    { id: "s1", name: "spark", isLocal: true },
    {
      exec: async () => {
        const err = new Error("podman: not found");
        err.code = "ENOENT";
        throw err;
      },
    }
  );
  assert.equal(result.available, false);
  assert.match(result.error, /not available on spark/i);
});

test("listVllmContainers falls back to the Docker socket API over SSH on a remote unit without Podman", async () => {
  const dockerRow = {
    Id: "f13cf92af7fdd6fda68dfde6bb734de3028d1a7cbb0af8aa2884cdfdaba5f0fc",
    Names: ["/deepseek-v4-flash"],
    Image: "vllm/vllm-openai:deepseek-v4-flash",
    Command: "vllm serve deepseek-ai/DeepSeek-V4-Flash --max-model-len 131072",
    Created: 1797452114,
    Ports: [{ IP: "0.0.0.0", PrivatePort: 8000, PublicPort: 18000, Type: "tcp" }],
    Labels: {},
    State: "running",
    Status: "Up 3 hours",
  };
  const inspectDoc = {
    Id: dockerRow.Id,
    Name: "/deepseek-v4-flash",
    Config: {
      Image: "vllm/vllm-openai:deepseek-v4-flash",
      Cmd: ["vllm", "serve", "deepseek-ai/DeepSeek-V4-Flash", "--max-model-len", "131072"],
      Env: [],
      Labels: {},
    },
    HostConfig: { NetworkMode: "bridge", PortBindings: { "8000/tcp": [{ HostIp: "0.0.0.0", HostPort: "18000" }] } },
    NetworkSettings: { Ports: { "8000/tcp": [{ HostIp: "0.0.0.0", HostPort: "18000" }] } },
  };
  const calls = [];
  const result = await listVllmContainers(
    { id: "s0", name: "spark-0", isLocal: false },
    {
      exec: async ({ args }) => {
        calls.push(args);
        if (args[0] === "ps") {
          const err = new Error("podman: not found");
          err.code = "ENOENT";
          throw err;
        }
        if (args[0] === "-s") {
          const url = args[args.length - 1];
          if (url.includes("/containers/json")) return JSON.stringify([dockerRow]);
          if (url.includes(`/containers/${dockerRow.Id}/json`)) return JSON.stringify(inspectDoc);
        }
        throw new Error(`unexpected ${args.join(" ")}`);
      },
      probe: false,
    }
  );
  assert.equal(result.available, true);
  assert.equal(result.containers.length, 1);
  assert.equal(result.containers[0].name, "deepseek-v4-flash");
  assert.equal(result.containers[0].runtime, "docker");
  assert.equal(result.containers[0].running, true);
  assert.equal(result.containers[0].hostPort, 18000);
  assert.ok(calls.some((a) => a[0] === "-s" && a.join(" ").includes("/var/run/docker.sock")));
});

test("probeModels reads ids and context from /v1/models", async () => {
  const probe = await probeModels({
    host: "127.0.0.1",
    port: 8000,
    fetchImpl: async (url) => {
      assert.match(String(url), /\/v1\/models$/);
      return {
        ok: true,
        json: async () => ({
          data: [
            { id: "qwen3-8b", max_model_len: 32768 },
            { id: "qwen3-8b-awq" },
          ],
        }),
      };
    },
  });
  assert.equal(probe.available, true);
  assert.deepEqual(probe.modelIds, ["qwen3-8b", "qwen3-8b-awq"]);
  assert.equal(probe.contextLength, 32768);
});

test("probeModels reports an unreachable or erroring endpoint", async () => {
  const failed = await probeModels({
    host: "127.0.0.1",
    port: 8000,
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  assert.equal(failed.available, false);
  assert.match(failed.error, /503/);

  const thrown = await probeModels({
    host: "127.0.0.1",
    port: 8000,
    fetchImpl: async () => {
      throw new Error("connect ECONNREFUSED");
    },
  });
  assert.equal(thrown.available, false);
  assert.match(thrown.error, /ECONNREFUSED/);
});

test("probeContainer resolves a local container and returns its models", async () => {
  const container = normalizeContainer(PS_ROW, INSPECT_DOC);
  const probe = await probeContainer(
    { id: "s1", name: "spark", isLocal: true },
    container,
    {
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ data: [{ id: "qwen3-8b", max_model_len: 32768 }] }),
      }),
    }
  );
  assert.equal(probe.available, true);
  assert.deepEqual(probe.modelIds, ["qwen3-8b"]);
});

test("resolvePodmanBenchTarget resolves the published port and served model", async () => {
  const target = await resolvePodmanBenchTarget(
    { id: "s1", name: "spark", isLocal: true },
    "vllm-qwen",
    {
      exec: fakeExec({
        ps: JSON.stringify([PS_ROW]),
        inspect: JSON.stringify([INSPECT_DOC]),
      }),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ data: [{ id: "qwen3-8b", max_model_len: 32768 }] }),
      }),
    }
  );
  assert.equal(target.port, 8001);
  assert.equal(target.host, null);
  assert.equal(target.custom, true);
  assert.equal(target.podman.name, "vllm-qwen");
  assert.equal(target.podman.modelId, "qwen3-8b");
  assert.equal(target.podman.contextLength, 32768);
  const resolved = await target.resolveTarget();
  assert.equal(resolved.host, "127.0.0.1");
  assert.equal(resolved.port, 8001);
  resolved.close?.();
});

test("resolvePodmanBenchTarget rejects unknown and stopped containers", async () => {
  await assert.rejects(
    () =>
      resolvePodmanBenchTarget({ id: "s1", name: "spark", isLocal: true }, "missing", {
        exec: fakeExec({ ps: "[]", inspect: "[]" }),
      }),
    (err) => err.status === 404
  );

  const stopped = { ...PS_ROW, State: "exited" };
  await assert.rejects(
    () =>
      resolvePodmanBenchTarget({ id: "s1", name: "spark", isLocal: true }, "vllm-qwen", {
        exec: fakeExec({ ps: JSON.stringify([stopped]), inspect: JSON.stringify([INSPECT_DOC]) }),
      }),
    (err) => err.status === 409
  );
});

test("resolvePodmanBenchTarget reports Podman being unavailable", async () => {
  await assert.rejects(
    () =>
      resolvePodmanBenchTarget({ id: "s1", name: "spark", isLocal: true }, "vllm-qwen", {
        exec: async () => {
          const err = new Error("podman: not found");
          err.code = "ENOENT";
          throw err;
        },
      }),
    (err) => err.status === 503 && /not available/i.test(err.message)
  );
});

test("findVllmContainer matches an id prefix", async () => {
  const found = await findVllmContainer(
    { id: "s1", name: "spark", isLocal: true },
    "abc123",
    { exec: fakeExec({ ps: JSON.stringify([PS_ROW]), inspect: JSON.stringify([INSPECT_DOC]) }) }
  );
  assert.equal(found?.name, "vllm-qwen");
});

test("runPodman passes argv through the injected executor and quotes remote arguments", async () => {
  let seen = null;
  const out = await runPodman(
    { id: "s1", name: "spark", isLocal: true },
    ["ps", "--format", "json"],
    {
      exec: async (ctx) => {
        seen = ctx;
        return "[]";
      },
    }
  );
  assert.equal(out, "[]");
  assert.deepEqual(seen.args, ["ps", "--format", "json"]);
  assert.equal(shellQuote("a'b"), "'a'\\''b'");
});

test("CONTAINER_REF_RE only accepts plain container references", () => {
  assert.equal(CONTAINER_REF_RE.test("vllm-qwen"), true);
  assert.equal(CONTAINER_REF_RE.test("abc123def456"), true);
  assert.equal(CONTAINER_REF_RE.test("vllm --rm"), false);
  assert.equal(CONTAINER_REF_RE.test("-rf"), false);
  assert.equal(CONTAINER_REF_RE.test(""), false);
});

const API_ROW = {
  Id: "abc123def4567890",
  Names: ["/vllm-qwen"],
  Image: "docker.io/vllm/vllm-openai:latest",
  Command: "vllm serve Qwen/Qwen3-8B",
  State: "running",
  Status: "Up 2 hours",
  Ports: [{ host_ip: "0.0.0.0", container_port: 8000, host_port: 8001, protocol: "tcp" }],
  Labels: {},
};

test("apiRowToPsRow adapts a libpod list object to the ps row shape", () => {
  const row = apiRowToPsRow(API_ROW);
  assert.equal(row.Id, "abc123def4567890");
  assert.deepEqual(row.Names, ["/vllm-qwen"]);
  assert.equal(row.State, "running");
  assert.equal(looksLikeVllm(row), true);
  assert.deepEqual(apiRowToPsRow({ Name: "solo", Image: "vllm/vllm-openai" }).Names, ["solo"]);
});

test("listVllmContainers uses the libpod socket transport when given a socket", async () => {
  const calls = [];
  const result = await listVllmContainers(
    { id: "s1", name: "spark", isLocal: true },
    {
      socketPath: "/nonexistent/podman.sock",
      probe: false,
      apiRequest: async (_socket, path) => {
        calls.push(path);
        if (path.endsWith("/containers/json?all=true")) return [API_ROW];
        if (path.endsWith("/containers/abc123def4567890/json")) return INSPECT_DOC;
        throw Object.assign(new Error("unexpected path"), { status: 404 });
      },
    }
  );
  assert.equal(result.available, true);
  assert.equal(result.containers.length, 1);
  assert.equal(result.containers[0].name, "vllm-qwen");
  assert.equal(result.containers[0].model, "Qwen/Qwen3-8B");
  assert.equal(result.containers[0].hostPort, 8001);
  assert.ok(calls.some((p) => p.startsWith("/v4.0.0/libpod/containers/json")));
});

test("listVllmContainers reports a missing API socket as unavailable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "foxdash-podman-"));
  try {
    const result = await listVllmContainers(
      { id: "s1", name: "spark", isLocal: true },
      { socketPath: join(dir, "missing.sock"), probe: false }
    );
    assert.equal(result.available, false);
    assert.match(result.error, /not available/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listVllmContainers talks HTTP over a real unix socket", async () => {
  const dir = mkdtempSync(join(tmpdir(), "foxdash-podman-"));
  const sock = join(dir, "podman.sock");
  const server = createServer((req, res) => {
    const url = req.url || "";
    if (url.includes("/containers/json")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([API_ROW]));
    } else if (url.includes("/containers/abc123def4567890/json")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(INSPECT_DOC));
    } else {
      res.writeHead(404).end("Not Found");
    }
  });
  await new Promise((resolve) => server.listen(sock, resolve));
  try {
    const result = await listVllmContainers(
      { id: "s1", name: "spark", isLocal: true },
      { socketPath: sock, probe: false }
    );
    assert.equal(result.available, true);
    assert.equal(result.containers[0].servedModel, "qwen3-8b");
    assert.equal(result.containers[0].contextLength, 32768);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

const DOCKER_ROW = {
  Id: "def456abc1237890",
  Names: ["/reverent_brattain"],
  Image: "vllm/vllm-openai:nightly",
  Command: "vllm serve Qwen/Qwen4-35B-A3B-FP8 --max-model-len auto",
  State: "running",
  Status: "Up 2 minutes",
  Ports: [{ IP: "0.0.0.0", PrivatePort: 8000, PublicPort: 8000, Type: "tcp" }],
  Labels: {},
};

const DOCKER_INSPECT = {
  Id: "def456abc1237890",
  Name: "/reverent_brattain",
  Config: {
    Image: "vllm/vllm-openai:nightly",
    Cmd: ["serve", "Qwen/Qwen4-35B-A3B-FP8", "--max-model-len", "131072"],
    Env: [],
    Labels: {},
  },
  HostConfig: {
    NetworkMode: "default",
    PortBindings: { "8000/tcp": [{ HostIp: "0.0.0.0", HostPort: "8000" }] },
  },
  NetworkSettings: {
    Ports: { "8000/tcp": [{ HostIp: "0.0.0.0", HostPort: "8000" }] },
  },
};

test("parsePsPorts reads Docker PrivatePort/PublicPort entries", () => {
  assert.deepEqual(
    parsePsPorts([{ IP: "0.0.0.0", PrivatePort: 8000, PublicPort: 8001, Type: "tcp" }]),
    [{ containerPort: 8000, hostPort: 8001, hostIp: "0.0.0.0", protocol: "tcp" }]
  );
  assert.equal(looksLikeVllm(dockerRowToPsRow(DOCKER_ROW)), true);
});

test("listVllmContainers merges Docker containers from the Docker socket", async () => {
  const result = await listVllmContainers(
    { id: "s1", name: "spark", isLocal: true },
    {
      socketPath: "",
      dockerSocketPath: "/nonexistent/docker.sock",
      probe: false,
      apiRequest: async (_socket, path) => {
        if (path === "/containers/json?all=true") return [DOCKER_ROW];
        if (path === "/containers/def456abc1237890/json") return DOCKER_INSPECT;
        throw Object.assign(new Error("unexpected path"), { status: 404 });
      },
    }
  );
  assert.equal(result.available, true);
  // Podman CLI transport is attempted first and fails (no binary in test env is
  // stubbed away by socketPath:"" falling back to CLI) — docker still succeeds.
  assert.equal(result.containers.length, 1);
  assert.equal(result.containers[0].runtime, "docker");
  assert.equal(result.containers[0].name, "reverent_brattain");
  assert.equal(result.containers[0].hostPort, 8000);
  assert.equal(result.containers[0].model, "Qwen/Qwen4-35B-A3B-FP8");
  assert.equal(result.containers[0].contextLength, 131072);
});

test("listVllmContainers stays available when Podman fails but Docker answers", async () => {
  const result = await listVllmContainers(
    { id: "s1", name: "spark", isLocal: true },
    {
      socketPath: "/nonexistent/podman.sock",
      dockerSocketPath: "/nonexistent/docker.sock",
      probe: false,
      apiRequest: async (_socket, path) => {
        if (path.startsWith("/v4.0.0/libpod") || path.startsWith("/v1.0.0/libpod")) {
          throw Object.assign(new Error("Not Found"), { status: 404 });
        }
        if (path === "/containers/json?all=true") return [DOCKER_ROW];
        if (path === "/containers/def456abc1237890/json") return DOCKER_INSPECT;
        throw Object.assign(new Error("unexpected path"), { status: 404 });
      },
    }
  );
  assert.equal(result.available, true);
  assert.equal(result.containers.length, 1);
  assert.equal(result.containers[0].runtime, "docker");
});

test("looksLikeOllama detects Ollama images, commands and the explicit label", () => {
  assert.equal(looksLikeOllama({ Image: "ollama/ollama:latest" }), true);
  assert.equal(looksLikeOllama({ Image: "custom:latest", Command: ["ollama", "serve"] }), true);
  assert.equal(
    looksLikeOllama({ Image: "custom:latest", Labels: { "ai.foxdash.bench": "ollama" } }),
    true
  );
  assert.equal(looksLikeOllama({ Image: "nginx:latest" }), false);
  assert.equal(containerKind({ Image: "vllm/vllm-openai:latest" }), "vllm");
  assert.equal(containerKind({ Image: "ollama/ollama:latest" }), "ollama");
  assert.equal(containerKind({ Image: "nginx:latest" }), null);
});

test("normalizeContainer tags Ollama containers with kind ollama", () => {
  const container = normalizeContainer({
    Id: "0123456789abcdef",
    Names: ["/ollama"],
    Image: "ollama/ollama:latest",
    State: "running",
    Command: "ollama serve",
    Ports: [{ container_port: 11434, host_port: 11434, protocol: "tcp" }],
  });
  assert.equal(container.kind, "ollama");
  assert.equal(container.hostPort, 11434);
  assert.equal(container.containerPort, 11434);
});

const ollamaFetch = async (url) => {
  assert.match(String(url), /127\.0\.0\.1:11434\/v1\/models$/);
  return {
    ok: true,
    json: async () => ({ data: [{ id: "qwen3:8b" }, { id: "llama3.2:3b" }] }),
  };
};

test("listVllmContainers adds a native Ollama entry when asked", async () => {
  const result = await listVllmContainers(
    { id: "s1", name: "spark", isLocal: true },
    {
      exec: fakeExec({ ps: "[]", inspect: "[]" }),
      nativeOllama: true,
      probe: false,
      fetchImpl: ollamaFetch,
    }
  );
  assert.equal(result.available, true);
  const native = result.containers.find((c) => c.id === "ollama-native");
  assert.ok(native, "native Ollama entry present");
  assert.equal(native.runtime, "native");
  assert.equal(native.kind, "ollama");
  assert.deepEqual(native.modelIds, ["qwen3:8b", "llama3.2:3b"]);
  assert.equal(native.model, "qwen3:8b");
  assert.equal(native.hostPort, 11434);
});

test("listVllmContainers omits native Ollama when nothing answers on 11434", async () => {
  const result = await listVllmContainers(
    { id: "s1", name: "spark", isLocal: true },
    {
      exec: fakeExec({ ps: "[]", inspect: "[]" }),
      nativeOllama: true,
      probe: false,
      fetchImpl: async () => {
        throw new Error("connect ECONNREFUSED");
      },
    }
  );
  assert.equal(result.available, true);
  assert.equal(result.containers.length, 0);
});

test("resolvePodmanBenchTarget resolves native Ollama with the ollama backend", async () => {
  const target = await resolvePodmanBenchTarget(
    { id: "s1", name: "spark", isLocal: true },
    "ollama-native",
    {
      exec: fakeExec({ ps: "[]", inspect: "[]" }),
      nativeOllama: true,
      fetchImpl: ollamaFetch,
    }
  );
  assert.equal(target.port, 11434);
  assert.equal(target.podman.backend, "ollama");
  assert.equal(target.podman.modelId, "qwen3:8b");
  const resolved = await target.resolveTarget();
  assert.equal(resolved.host, "127.0.0.1");
  assert.equal(resolved.port, 11434);
  resolved.close?.();
});
