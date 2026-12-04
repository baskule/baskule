# Runtime A/B benchmark

Build at the product revision you want to measure. The fleet command creates a fresh Compose project, starts two nodes against private RustFS, configures the repository's fake model, and removes the project when it exits. Omit `--target` to let Docker assign the loopback port.

```sh
scripts/worktree setup
source scripts/env.sh
scripts/worktree runtime
BASKULE_TAG=runtime-bench deploy/build.sh --no-deploy
BASKULE_TAG=runtime-bench node e2e/perf/runtime-bench/bench.mjs \
  --runtime celld --label celld-main --target http://127.0.0.1:47883 --runs 5 \
  --upgrade-image "$RUNTIME_BENCH_UPGRADE_IMAGE"
```

Set `RUNTIME_BENCH_UPGRADE_IMAGE` to a locally built celld node image with a distinct ID and a compatible bucket format. M8 replaces node images while the deployed application and its state stay fixed. Choose one immutable image from each build when comparing runtimes. Without an upgrade image, the run marks M8 as skipped. `RUNTIME_BENCH_CPUS` and `RUNTIME_BENCH_MEMORY` set per-node limits, with defaults of 2 CPU cores and 3 GiB. Keep limits, image builds, and other host workload comparable. Use a clean worktree without `deploy/.env`.

On a workerd checkout, build with the same command and pass `--runtime workerd`. Supply a compatible workerd image for `--upgrade-image`. Workerd readiness comes from the cluster listener. `RUNTIME_BENCH_EVIDENCE` can point both checkouts at the same evidence directory.

For the single-node development stack, omit the port and let the adapter launch this worktree's full profile. An existing full profile can be selected with its exact loopback URL. The development stack uses LocalStore and supports M1–M4, M6, and M9.

```sh
node e2e/perf/runtime-bench/bench.mjs --runtime celld --mode dev --label celld-dev --runs 5
node --test e2e/perf/runtime-bench/bench.test.mjs
```

Use `--only m1,m3` to rerun selected metrics. The command writes `results.json` and `summary.md` under `.run/evidence/runtime-bench/<label>-<timestamp>/`. JSON includes raw samples and individual failures. Median uses the middle pair for even counts. p95 uses nearest rank, so it equals the maximum for five trials.

| Metric | Measurement |
| --- | --- |
| M1 | Prepare a project and empty thread. Restart the runtime fleet. Time authenticated Control followed by validated shell, an immediate shell read, and send through the first observed native Pi session event. Each trial uses the same logical fixture shape. The test reuses the benchmark bucket across trials and has no fixture alarms or in-flight turns at restart. |
| M2 | Warm each new thread with one fake turn, then time the second send through its matching completed run event. Require the scripted reply and a matching request in the fake-model ledger. |
| M3 | Time the acknowledged `thread.create` command on an open socket. Read the resulting thread and advanced snapshot sequence outside the timed interval. |
| M4 | Warm a thread in each of 1, 4, or 8 spaces. Send together directly to one node with its peer stopped. The report includes per-turn latency and turns per second for each wave size. |
| M5 | Establish ownership while the peer is stopped. Start the peer and verify that the fake model receives a long turn. Signal the owner while writing numbered threads. Probe the shell through the edge and verify the acknowledged sequence through the survivor. An unacknowledged write can still appear after recovery. |
| M6 | Stop previous fixtures and restart before sampling idle RSS. Seed and read the shell in 1, 4, or 8 spaces on the selected node. RSS is the sum of process resident bytes, which can count shared pages more than once. |
| M7 | Stop earlier fixtures, then take proxy counter deltas around a warm turn and a full idle minute. The proxy includes all fleet S3 traffic during each window, including leases. It counts HTTP payload bytes and reports upstream errors by verb. |
| M8 | Alternate the two image IDs in successive trials. Replace one node at a time, wait for readiness, and continue shell probes through the edge. |
| M9 | Record image sizes and digests, running containers, processes, and ports. Time a stopped node from the start command to its direct readiness response. The development adapter times the stack restart command, which includes shutdown. |

A failed probe means an HTTP error, invalid shell response, or transport failure. A hung probe reaches the two-second client deadline. Recovery and rollout results include edge routing and the observation interval. Failover records the first successful edge probe and the first one after confirmed owner exit. Acknowledged thread checks describe logical writes visible in the product shell.

## Adapter contract

Each runtime module exports `createAdapter(options)`. Options contain `mode` (`fleet` or `dev`), optional `target` and `upgradeImage`, and the absolute evidence `directory`. The adapter owns provisioning, verifies isolation before changing state, and cleans up on setup failure and on `close()`.

```ts
type AdapterOptions = {
  mode: "fleet" | "dev";
  target?: string;
  upgradeImage?: string;
  directory: string;
};
type Node = { id: string; url: string };
type Startup = { id: string; startupMs: number };
type VerbCounts = {
  requests: number;
  requestBytes: number;
  responseBytes: number;
  httpErrors: number;
  streamErrors: number;
};

interface Adapter {
  target: string;
  admin: { email: string; password: string };
  fakeUrl: string;
  fakeRequestsUrl: string;
  configureFake?: boolean;
  storage: string;
  nodes(): Promise<Node[]>;
  restart(ids: string[]): Promise<Startup[]>;
  rss(id: string): Promise<{ rssBytes: number; processCount: number; cpuTicks?: number }>;
  facts(): Promise<object>;
  close(): Promise<void>;
  stop?(id: string, signal: "SIGKILL" | "SIGTERM"): Promise<void>;
  start?(id: string): Promise<Startup>;
  traffic?(): Promise<{ inFlight: number; verbs: Record<string, VerbCounts> }>;
  upgrade?: {
    original: string;
    candidate: string;
    roll(id: string, image: string): Promise<void>;
  };
}

declare function createAdapter(options: AdapterOptions): Promise<Adapter>;
```

- `target` is the product edge. Each node URL reaches that node's HTTP and WebSocket ingress directly. Return two nodes for fleet mode and one for dev mode. Keep node IDs and ordering stable across restarts. Report current node URLs on every call. Stop all nodes passed to `restart` before starting any of them. Preserve durable state and return once the nodes serve.
- `stop` sends the exact signal, waits for exit, and leaves the node offline. `start` starts the same node with its state and waits for direct readiness. Use both methods for fleet mode, so the benchmark can prove single-node placement by stopping the peer.
- `rss` returns the process-tree RSS on the selected node. `facts` returns nonsecret build and topology data, including module hashes, image digests and sizes, CPU and memory limits, eviction settings, service and process counts, and ports where applicable.
- `fakeUrl` is the fake model endpoint as seen by the product. `fakeRequestsUrl` is the host-visible fake ledger endpoint and returns an array. Set `configureFake` only for an adapter-owned disposable installation. The benchmark checks the configured provider, endpoint, and model before sending any turn.
- `traffic` returns cumulative counters from [proxy.mjs](proxy.mjs). Point the runtime's S3 endpoint at the proxy and preserve the original signed host and escaped path. The proxy's counters endpoint is `/_runtime-bench/s3`.
- `upgrade.roll` replaces one node with the requested immutable build and waits for readiness. Preserve its identity and state. Keep the peer serving. Both build IDs must work in either transition direction.
