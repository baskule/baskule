import { randomBytes, randomUUID, createHash, X509Certificate } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { connect } from "node:tls";
import { acquireHostLock } from "../../../scripts/check-lock.mjs";
import { acquireStackLock, command, json, root, until } from "./control.mjs";
import { metricsPath } from "./proxy.mjs";

const devState = join(root, ".run/stack/stack.json");
const readState = () => JSON.parse(readFileSync(devState, "utf8"));
const fakeScript = join(root, "platform/dev/fake-llm/server.mjs");

async function bundleHashes(prefix, files) {
  return Object.fromEntries(await Promise.all(files.map(async (file) => [
    file,
    (await command("sha256sum", [join(root, prefix, file)])).split(" ")[0],
  ])));
}

function processSample(parent) {
  const processes = descendants(parent).flatMap((pid) => {
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return [{
        rssBytes: Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0) * 1024,
        cpuTicks: Number(fields[11]) + Number(fields[12]),
      }];
    } catch (error) {
      if (pid === parent || (error.code !== "ENOENT" && error.code !== "ESRCH")) throw error;
      return [];
    }
  });
  return {
    processCount: processes.length,
    rssBytes: processes.reduce((sum, p) => sum + p.rssBytes, 0),
    cpuTicks: processes.reduce((sum, p) => sum + p.cpuTicks, 0),
  };
}

function descendants(parent) {
  const processes = readdirSync("/proc").filter((entry) => /^\d+$/.test(entry)).flatMap((entry) => {
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const [state, ppid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return state === "Z" ? [] : [[Number(entry), Number(ppid)]];
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
      return [];
    }
  });
  const result = new Set([parent]);
  for (const pid of result) {
    for (const [child, ppid] of processes) if (ppid === pid) result.add(child);
  }
  return [...result];
}

async function devAdapter(options) {
  const existing = existsSync(devState) ? readState() : null;
  if (existing && existing.worktree !== root) throw new Error("Dev stack belongs to another worktree");
  const attached = existing?.phase === "running";
  if (attached && options.target !== existing.urls.loopback) {
    throw new Error("Pass this worktree's exact loopback URL to benchmark an existing full profile");
  }
  const env = { ...process.env, BASKULE_STACK_PROXY: "0" };
  for (const key of ["LLM_BASE_URL", "LLM_API_KEY", "LLM_MODEL"]) delete env[key];
  const stack = (args) => command("scripts/stack", args, { env, timeout: 600_000 });
  const down = () => attached ? Promise.resolve() : stack(["down"]);
  if (!attached) {
    try { await stack(["up", "--profile", "full"]); }
    catch (error) {
      if (existsSync(devState)) await down();
      throw error;
    }
  }
  try {
    await stack(["doctor"]);
    const state = readState();
    const target = state.urls.loopback;
    if (state.worktree !== root || state.profile !== "full" || (options.target && options.target !== target)) {
      throw new Error("Dev mode requires this worktree's full profile and its exact loopback URL");
    }
    const fake = `http://127.0.0.1:${state.ports["fake-llm"]}`;
    return {
      target, admin: state.admin, fakeUrl: `${fake}/v1`, fakeRequestsUrl: `${fake}/_fake/requests`,
      storage: "workerd development local SQLite",
      nodes: async () => [{ id: "workerd", url: target }],
      restart: async () => {
        const start = performance.now();
        await stack(["restart", "workerd"]);
        return [{ id: "workerd", startupMs: performance.now() - start }];
      },
      rss: async () => processSample(readState().processes.workerd.pid),
      facts: async () => {
        const current = readState();
        const pid = current.processes.workerd.pid;
        return {
          ports: current.ports,
          containerCount: 0,
          node: processSample(pid),
          services: Object.keys(current.processes),
          build: {
            bundles: await bundleHashes(".run/stack/app", [
              "runtime/index.js", "web-worker/index.js",
            ]),
            executableSha256: await command("sha256sum", [`/proc/${pid}/exe`]).then((result) => result.split(" ")[0]),
            cpuAffinity: /^Cpus_allowed_list:\s+(.+)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1],
            limits: (await command("prlimit", ["--pid", String(pid), "--as", "--cpu", "--output", "RESOURCE,SOFT,HARD", "--noheadings"])).split("\n"),
          },
        };
      },
      close: down,
    };
  } catch (error) {
    await down();
    throw error;
  }
}

async function standbyAdapter({ target: requested, directory, upgradeImage, https, bucketLatencyMs = 0 }) {
  const services = ["baskule-workerd-a", "baskule-workerd-b"];
  const port = requested ? Number(new URL(requested).port) : 0;
  if (requested && (!port || requested !== `http://127.0.0.1:${port}` || port === 47090)) {
    throw new Error("Standby target must be an unused http://127.0.0.1:<port>; port 47090 is reserved for installations");
  }

  const project = `baskule-rbench-${createHash("sha256").update(root).digest("hex").slice(0, 8)}-${randomUUID().slice(0, 8)}`;
  const dockerEnv = Object.fromEntries(["PATH", "HOME", "DOCKER_CONFIG", "XDG_RUNTIME_DIR"].flatMap((key) =>
    process.env[key] ? [[key, process.env[key]]] : []));
  const docker = (args, options) => command("docker", args, { env: dockerEnv, ...options });
  function assertOwned(info) {
    const labels = info.Config.Labels;
    if (labels["com.docker.compose.project"] !== project ||
        labels["com.docker.compose.project.working_dir"] !== join(root, "deploy") ||
        labels["baskule.instance"] === "baskule") {
      throw new Error(`Container ${info.Name} is outside this benchmark project`);
    }
  }

  const deploymentLock = await acquireStackLock();
  const traceS3 = process.env.RUNTIME_BENCH_S3_TRACE === "1";
  let releaseHost;
  let compose;
  let started = false;

  async function close() {
    try {
      if (started) {
        const ids = await docker(["ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`]);
        if (ids) {
          const containers = JSON.parse(await docker(["inspect", ...ids.split(/\s+/)]));
          for (const info of containers) assertOwned(info);
          if (traceS3) {
            try {
              const log = await compose(["logs", "--no-color", "--no-log-prefix", "s3-proxy"]);
              writeFileSync(join(directory, "s3-requests.jsonl"), log + "\n", { mode: 0o600 });
            } catch (error) {
              console.warn(`Could not save S3 trace: ${error.message}`);
            }
          }
          try {
            const state = containers.filter(info => services.includes(info.Config.Labels["com.docker.compose.service"]))
              .map(info => ({ name: info.Name, state: info.State }));
            writeFileSync(join(directory, "workerd-state.json"), JSON.stringify(state, null, 2), { mode: 0o600 });
            const logs = await compose(["logs", "--no-color", "--tail=250", ...services]);
            writeFileSync(join(directory, "workerd-nodes.log"), logs, { mode: 0o600 });
            const edge = await compose(["logs", "--no-color", "--tail=300", "baskule-edge"]);
            writeFileSync(join(directory, "edge.log"), edge, { mode: 0o600 });
          } catch (error) {
            console.warn(`Could not save workerd exit diagnostics: ${error.message}`);
          }
        }
        await compose(["down", "--volumes"], { timeout: 180_000 });
      }
    } finally {
      releaseHost?.();
      await deploymentLock();
    }
  }

  try {
    releaseHost = await acquireHostLock("features");
    const tag = process.env.BASKULE_TAG ?? "local";
    const imageFacts = async (image) => {
      const [info] = JSON.parse(await docker(["image", "inspect", image]));
      return { id: info.Id, digests: info.RepoDigests ?? [], bytes: info.Size };
    };
    const [original, computerd, computer, upgrade] = await Promise.all([
      imageFacts(`baskule-workerd:${tag}`),
      imageFacts(`baskule-computerd:${tag}`),
      imageFacts(`baskule-computer:${tag}`),
      upgradeImage ? imageFacts(upgradeImage) : null,
    ]);
    if (upgrade?.id === original.id) throw new Error("Upgrade image must have a different image ID");
    if (existsSync(join(root, "deploy/.env"))) {
      throw new Error("Use a clean worktree without deploy/.env for the disposable standby stack");
    }
    const setupToken = randomBytes(24).toString("hex");
    const admin = { email: "admin@runtime-bench.test", password: randomBytes(24).toString("hex") };
    const env = {
      ...dockerEnv,
      BASKULE_PORT: String(port), BASKULE_EDGE: "http", SETUP_TOKEN: setupToken,
      WORKERD_CPUS: process.env.RUNTIME_BENCH_CPUS ?? "1",
      WORKERD_MEMORY: process.env.RUNTIME_BENCH_MEMORY ?? "3g",
      RUNTIME_BENCH_NODE_A: original.id,
      RUNTIME_BENCH_NODE_B: original.id,
    };
    const image = { image: original.id };
    const nodeKeys = Object.fromEntries(services.map((id, i) => [id, i === 0 ? "RUNTIME_BENCH_NODE_A" : "RUNTIME_BENCH_NODE_B"]));
    const nodeOverrides = Object.fromEntries(services.map((id) => [id, {
      image: "${" + nodeKeys[id] + "}",
      restart: "no",
      environment: {
        AWS_ENDPOINT_URL: "http://s3-proxy:47093",
        ...(https && { PUBLIC_ORIGINS: "https://localhost:47443" }),
      },
      ports: ["127.0.0.1::47091", "127.0.0.1::47092"],
    }]));
    const mount = (source, target) => ({ type: "bind", source, target, read_only: true, bind: { create_host_path: false } });
    const sidecar = (script, args, internalPort) => ({
      image: computerd.id,
      entrypoint: ["node", "/bench.mjs", ...args],
      volumes: [mount(script, "/bench.mjs")],
      ports: [`127.0.0.1::${internalPort}`],
      networks: ["baskule-net"],
      healthcheck: { disable: true },
      cpus: 0.5,
      mem_limit: "256m",
    });
    const overlay = resolve(directory, "compose.json");
    writeFileSync(overlay, JSON.stringify({
      services: {
        setup: image,
        "baskule-bootstrap": image,
        ...nodeOverrides,
        ...(https && { "baskule-edge": {
          environment: { BASKULE_SITE: "http://:47090 https://localhost:47443", BASKULE_AUTO_HTTPS: "auto_https disable_redirects", BASKULE_TLS: "tls internal" },
          ports: ["127.0.0.1::47443"],
        } }),
        "baskule-computerd": {
          image: computerd.id,
          environment: { COMPUTER_GUARD_IMAGE: computerd.id, COMPUTER_IMAGE: computer.id },
        },
        "baskule-computer-image": { image: computer.id },
        "fake-llm": sidecar(fakeScript, ["--port", "47098", "--host", "0.0.0.0"], 47098),
        "s3-proxy": sidecar(join(import.meta.dirname, "proxy.mjs"),
          ["http://baskule-rustfs:47093", "47093", String(bucketLatencyMs), ...(traceS3 ? ["--trace"] : [])], 47093),
      },
    }, null, 2));
    const composeArgs = [
      "compose", "--project-name", project, "--env-file", "/dev/null",
      "--project-directory", join(root, "deploy"),
      "-f", resolve(root, "deploy/docker-compose.yml"), "-f", overlay,
    ];
    compose = (args, extra = {}) => docker([...composeArgs, ...args], { env, ...extra });

    const ids = async (service) => (await docker([
      "ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`,
      ...(service ? ["--filter", `label=com.docker.compose.service=${service}`] : []),
    ])).split(/\s+/).filter(Boolean);
    const inspect = async (service) => {
      const found = await ids(service);
      if (!found.length) throw new Error(`No containers in disposable project ${project}`);
      const infos = JSON.parse(await docker(["inspect", ...found]));
      for (const info of infos) assertOwned(info);
      return infos;
    };
    const nodeInfo = async (id) => {
      if (!services.includes(id)) throw new Error(`Unknown benchmark node ${id}`);
      const infos = await inspect(id);
      if (infos.length !== 1) throw new Error(`Expected one container for ${id}`);
      return infos[0];
    };
    const endpoint = (info, internal) => {
      if (!info.State.Running) throw new Error(`${info.Name} stopped with exit code ${info.State.ExitCode}`);
      const binding = info.NetworkSettings.Ports[`${internal}/tcp`]?.[0];
      if (!binding || binding.HostIp !== "127.0.0.1") throw new Error(`Missing loopback port for ${info.Name}`);
      return `http://127.0.0.1:${binding.HostPort}`;
    };
    const ready = async (id) => until(`${id} runtime readiness`, async () => {
      const info = await nodeInfo(id);
      if (info.State.Status === "exited") throw new Error(`${id} exited with status ${info.State.ExitCode}`);
      if (!info.State.Running || !info.NetworkSettings.Ports?.[`47092/tcp`]?.length) return false;
      const response = await fetch(`${endpoint(info, 47092)}/ready`, {
        signal: AbortSignal.timeout(1_000),
      }).catch(() => null);
      await response?.body?.cancel();
      return response?.ok;
    });
    const stop = async (id, signal) => {
      const info = await nodeInfo(id);
      if (!info.State.Running) return;
      await docker(["kill", "--signal", signal, info.Id]);
      return Number(await docker(["wait", info.Id], { timeout: 75_000 }));
    };
    const start = async (id) => {
      const info = await nodeInfo(id);
      if (info.State.Running) throw new Error(`${id} must be stopped before start`);
      const at = performance.now();
      await docker(["start", info.Id]);
      const dockerStartMs = performance.now() - at;
      await ready(id);
      return { id, startupMs: performance.now() - at, dockerStartMs };
    };
    const roll = async (id, next) => {
      const info = await nodeInfo(id);
      if (!upgrade || ![upgrade.id, original.id].includes(next) || info.Image === next) {
        throw new Error(`Invalid image transition for ${id}`);
      }
      env[nodeKeys[id]] = next;
      const at = performance.now();
      await compose(["up", "-d", "--no-deps", "--no-build", "--pull", "never", "--force-recreate", id]);
      const recreatedAt = performance.now();
      await ready(id);
      const readyMs = performance.now() - recreatedAt;
      if ((await nodeInfo(id)).Image !== next) throw new Error(`Wrong image after replacing ${id}`);
      return { recreateMs: recreatedAt - at, readyMs };
    };

    started = true;
    try {
      await compose(["up", "-d", "--no-build", "--pull", "missing"], { timeout: 300_000 });
    } catch (error) {
      const status = await compose(["ps", "-a"]).catch(() => "");
      throw new Error(`Disposable standby startup failed\n${status}\n${error.stderr ?? error.message}`);
    }
    await Promise.all(services.map(ready));
    const one = async (service) => (await inspect(service))[0];
    const edge = await one("baskule-edge");
    const target = endpoint(edge, 47090);
    let spki;
    if (https) {
      const connection = new URL(endpoint(edge, 47443)).host;
      const { hostname, port } = new URL(`https://${connection}`);
      spki = await until("Caddy HTTPS certificate", () => new Promise(resolve => {
        // This is the disposable listener we just created. Chromium pins its public key.
        const socket = connect({ host: hostname, port: Number(port), servername: "localhost", rejectUnauthorized: false }, () => {
          const key = new X509Certificate(socket.getPeerCertificate().raw).publicKey.export({ type: "spki", format: "der" });
          socket.destroy();
          resolve(createHash("sha256").update(key).digest("base64"));
        });
        socket.setTimeout(1_000, () => socket.destroy());
        socket.once("close", () => resolve(false));
        socket.once("error", () => resolve(false));
      }), 20_000);
    }
    const fakeRequestsUrl = `${endpoint(await one("fake-llm"), 47098)}/_fake/requests`;
    const proxyUrl = `${endpoint(await one("s3-proxy"), 47093)}${metricsPath}`;
    await Promise.all([json(fakeRequestsUrl), json(proxyUrl)]);
    const setup = await json(`${target}/api/baskule/setup`);
    if (!setup.required) throw new Error("Expected fresh disposable benchmark state");
    await json(`${target}/api/baskule/setup`, {
      method: "POST", headers: { "content-type": "application/json", origin: target },
      body: JSON.stringify({ ...admin, name: "Benchmark Admin", token: setupToken }),
    });

    return {
      target, admin, fakeRequestsUrl, fakeUrl: "http://fake-llm:47098/v1", configureFake: true,
      browserNetwork: { namespace: `/proc/${edge.State.Pid}/ns/net`, target: https ? "https://localhost:47443" : "http://127.0.0.1:47090", spki },
      storage: "RustFS through the S3 counting proxy",
      nodes: async () => Promise.all(services.map(async (id) => ({ id, url: endpoint(await nodeInfo(id), 47091) }))),
      stop, start,
      restart: async (nodes) => {
        await Promise.all(nodes.map((id) => stop(id, "SIGTERM")));
        return Promise.all(nodes.map(start));
      },
      rss: async (id) => {
        const info = await nodeInfo(id);
        return processSample(info.State.Pid);
      },
      traffic: () => json(proxyUrl),
      upgrade: upgrade && { original: original.id, candidate: upgrade.id, roll },
      facts: async () => {
        const containers = await inspect();
        const node = await nodeInfo(services[0]);
        const listenerPorts = {
          ...Object.fromEntries(services.map(id => [id, [47091, 47092]])),
          "baskule-edge": https ? [47090, 47443] : [47090],
          "baskule-computerd": [47094],
          "fake-llm": [47098],
          "baskule-rustfs": [47093],
          "s3-proxy": [47093],
        };
        const facts = await Promise.all(containers.map(async (info) => ({
          service: info.Config.Labels["com.docker.compose.service"],
          running: info.State.Running,
          image: await imageFacts(info.Image),
          cpuLimit: info.HostConfig.NanoCpus / 1e9,
          memoryLimitBytes: info.HostConfig.Memory,
          portBindings: info.NetworkSettings.Ports,
          processCount: info.State.Running ? (await docker(["top", info.Id, "-eo", "pid"])).split("\n").length - 1 : 0,
        })));
        return {
          project, containerCount: facts.filter((info) => info.running).length,
          processCount: facts.reduce((count, info) => count + info.processCount, 0),
          containers: facts, listenerPorts, computer, original, upgrade,
          spaceEvictionDisabled: true,
          spaceRuntimeIdleSeconds: 300,
          executableSha256: (await docker(["exec", node.Id, "sha256sum", "/usr/local/bin/workerd"])).split(" ")[0],
          bundles: { "runtime/index.js": (await docker(["exec", node.Id, "sha256sum", "runtime/index.js"])).split(" ")[0] },
        };
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export function createAdapter(options) {
  return options.mode === "dev" ? devAdapter(options) : standbyAdapter(options);
}
