# Embedded Pi

SpaceCell runs T3 and the Pi coding-agent SDK 1.7.0. T3's Pi provider uses its normal
JSONL protocol through a virtual child process. The cell spawner accepts `pi`
and routes it back to the same SpaceCell.

```text
T3 Pi provider → ChildProcessSpawner → /_baskule/agent/pi/<process> → Pi RPC
```

celld buffers request bodies created in JavaScript. The spawner opens a streamed
stdout response and sends stdin in finite requests. A retained boot event owns
SDK continuations and stream keepalives for [celld issue #258](https://github.com/denoland/celld/issues/258).
SpaceCell multiplexes the agent and T3 alarm deadlines and closes their scopes
when it disposes the space. The public Worker blocks access to the internal route.

Pi handles session history and branch operations. The build replaces its session
filesystem calls with an in-memory view for each process. Writes go through the
shared SQL client to Baskule's existing SQLite filesystem. Session entries append
in order to SQLite chunk rows. Reopening a session reloads those rows. The host
awaits the corresponding append before forwarding a completed message. T3 reads the same session JSONL
paths through its own filesystem. This makes session resume independent of the
computer and the lifetime of the isolate.

The bundle compiles T3's Pi MCP extension from the upstream source template.
Each process supplies its own environment and T3 MCP credentials. The adapter
still manages the extension reference. Pi does not read or evaluate runtime
extension files.

The model and key come from installation settings in ControlCell. The Pi host
uses the corresponding pi-ai API and exposes the configured model. OpenCode
Zen uses a public token. The shell and file tools start the space
computer on demand and execute through computerd. Plain chat can run without it.

Web fetch rejects URLs with private hostnames, including redirect targets.
workerd resolves DNS and opens the connection. The Helm celld policy isolates
ingress. A celld egress policy also applies to its cluster, storage, computerd
and configured private plugin connections.

## Local verification

Run `scripts/worktree runtime` from the worktree root. Build the local computer
images with `deploy/build.sh --no-deploy` if they are missing. From the root,
start the fake-model harness and run its Pi RPC checks.

```sh
source scripts/env.sh
platform/src/agent/test/devstack.sh start --clean
node platform/src/agent/test/pi-rpc.mjs
platform/src/agent/test/devstack.sh stop
```

The Pi checks cover plain chat, a shell tool, abort, and a follow-up after restarting celld.
