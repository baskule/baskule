# Workerd runtime benchmark

`standby` is the default mode. It starts a disposable Compose project with Caddy, two workerd peers, a shared RustFS bucket, and the repository's fake model. Caddy serves the hosted web files and selects the first ready peer. Use a clean worktree without `deploy/.env`.

```sh
scripts/worktree setup
source scripts/env.sh
BASKULE_TAG=runtime-bench deploy/build.sh --no-deploy
BASKULE_TAG=runtime-bench node e2e/perf/runtime-bench/bench.mjs --label standby --runs 5
```

Docker assigns a loopback port by default. To choose a port, pass `--target http://127.0.0.1:<unused-port>`. To exercise a rolling image replacement (M8), pass `--upgrade-image` with a local workerd image whose ID differs from the original. The image must support the same storage format. The default per-peer limits are one CPU and 3 GiB. Set `RUNTIME_BENCH_CPUS` and `RUNTIME_BENCH_MEMORY` to change them.

Use `--mode dev` for the worktree's full development profile. It uses workerd with local SQLite and supports M1–M4, M6, and M9. Pass the exact loopback URL to attach to an existing full profile.

```sh
node e2e/perf/runtime-bench/bench.mjs --mode dev --label dev --runs 5
node --test e2e/perf/runtime-bench/bench.test.mjs
```

Use `--only m1,m3` to select metrics. The benchmark writes raw samples and errors to `results.json` and distributions to `summary.md` under `.run/evidence/runtime-bench/<label>-<timestamp>/`. The median averages the middle pair for even counts. The p95 uses nearest rank and equals the maximum for five trials.

In standby mode, `--bucket-latency-ms 10` adds 10 ms in each direction without changing bandwidth or signing. Set `RUNTIME_BENCH_S3_TRACE=1` to record S3 request timing, method, path, and status in `s3-requests.jsonl`.

For browser timings, install Chromium with `(cd e2e && pnpm exec playwright install chromium)` and set `RUNTIME_BENCH_BROWSER=1`. M1 times a fresh navigation after a second restart. M5 and M8 keep a chat open through the operation. Set `RUNTIME_BENCH_BROWSER=isolated` with `--https` in standby mode to measure HTTPS inside Caddy's network namespace. Chromium pins the disposable certificate's public key and records the negotiated protocol.

| Metric | Measurement |
| --- | --- |
| M1 | Prepare a project and empty thread. Restart the workerd peers. Time authenticated Control followed by validated shell, an immediate shell read, and send through the first observed native Pi session event. Each trial uses the same logical fixture shape. The test reuses the benchmark bucket across trials and has no fixture alarms or in-flight turns at restart. |
| M2 | Warm each new thread with one fake turn, then time the second send through its matching completed run event. Require the scripted reply and a matching request in the fake-model ledger. |
| M3 | Time the acknowledged `thread.create` command on an open socket. Read the resulting thread and advanced snapshot sequence outside the timed interval. |
| M4 | Warm a thread in each of 1, 4, or 8 spaces. Send together directly to one node with its peer stopped. The report includes per-turn latency and turns per second for each wave size. |
| M5 | Establish ownership while the peer is stopped. Start the peer and verify that the fake model receives a long turn. Signal the owner while writing numbered threads. Probe the shell through the edge and verify the acknowledged sequence through the survivor. Measure direct and forwarded shell reads after the original peer rejoins. An unacknowledged write can still appear after recovery. |
| M6 | Stop previous fixtures and restart before sampling idle RSS. Seed and read the shell in 1, 4, or 8 spaces on the selected node. RSS is the sum of process resident bytes, which can count shared pages more than once. |
| M7 | Stop earlier fixtures, then take proxy counter deltas around a warm turn and a full idle minute. The proxy includes both peers’ S3 traffic during each window, including leases. It counts HTTP payload bytes and reports upstream errors by verb. |
| M8 | Alternate the two image IDs in successive trials. Replace one node at a time, wait for readiness, and continue shell probes through the edge. Replace the second peer first. |
| M9 | Record image sizes and digests, running containers, processes, and ports. Time a stopped node from the start command to its direct readiness response. The development adapter times the stack restart command, which includes shutdown. |

A failed probe means an HTTP error, invalid shell response, or transport failure. A hung probe reaches the two-second client deadline. The report includes the slowest probe and the slowest successful probe. Recovery and rollout results include edge routing and the observation interval. Failover records the first successful edge probe and the first one after confirmed owner exit. Acknowledged thread checks describe logical writes visible in the product shell.
