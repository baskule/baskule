# platform/src/space — SpaceCell

One Durable Object per space (name = spaceId) running T3 Code's server, trimmed and built for workerd from the fork
(`app/apps/server/src/baskule/workerd/`), and the embedded Pi agent (`../agent/`), on one SQLite database
through one shared SQL client. Contract: `platform/src/shared/contract.ts` and `platform/README.md`.

## Build

The T3 bundle is a build artifact, not committed:

```sh
T3_APP_DIR=<path-to-app-checkout> src/space/sync-bundle.sh   # → src/space/t3/space-cell.js (~16 MiB, gitignored)
pnpm run build                                                      # the Worker imports it (lazily, on first boot)
```

`T3_APP_DIR` defaults to the repository's `app/` (the fork), with dependencies installed
(`CI=1 pnpm install`). `t3/space-cell.d.ts` declares the bundle's API; keep it in sync with
`apps/server/src/baskule/workerd/spaceServer.ts`.

## Feedback loop (one command)

```sh
node src/space/test/run.mjs [--sync] [--keep] [--only a,b] [--skip-schedule]   # ≈ 1.5 min, 12 checks, no Docker
```

It starts the fake LLM (:47551), a fake computerd (`test/fake-computerd.mjs`, :47552, the computerd files/exec
subset over `test/.run/computers/<space>`) and `celld dev` on `test/harness/` (:47550, clean state; Worker
`entry.ts` plays the front: it sets `x-baskule-base`, the test sets `x-baskule-identity`; the SpaceCell is the
production class with its embedded Pi; `TestControlCell` supplies organization settings and answers the recheck). No Docker. Checks:
identity required (missing/forged/ticket of another identity), route allowlist, a streamed turn with the author
stamped, RPC allowlist, rename/search/snooze/pin/unread/queue edit+cancel/stop/archive, files (computer untouched while
chatting; write/list/read/download through computerd; attachment upload and download), push revoke and 60 s recheck,
webhook, a schedule fired by the DO alarm while the space was asleep, persistence across a celld restart (environment
id, history, chat folder, follow-up turn), two spaces isolated in one isolate and delete, status/revoke without boot.
`--sync` rebuilds the bundle first. Logs: `test/.run/*.log`. `test/devstack.sh start|stop` runs the same stack by hand.

## Lifecycle

- T3 boots on the first client request, webhook, or due alarm. Control calls such as `/_baskule/status` keep a cold runtime asleep.
- T3 sends Pi commands through the cell's own stub at `/_baskule/agent/pi/*`. The retained boot event keeps native I/O alive for [celld issue #258](https://github.com/denoland/celld/issues/258).
- One alarm multiplexes the socket recheck, active-run heartbeat, next scheduled task or snooze, and idle cleanup. Pi uses its own deadline on the same alarm.
- `/_baskule/stop` stops the threads and the computer. `/_baskule/delete` also deletes the space database and computer.

- If celld hands the cell to another node while T3 still runs here (`no db for <cell>`), this copy disposes itself.

Vars: `COMPUTERD_URL`, `COMPUTERD_TOKEN`, `PUBLIC_ORIGINS` (first one
makes webhook URLs absolute), `BASKULE_LOG_LEVEL` (default `Warn`), and the agent's vars (`../agent/README.md`).
