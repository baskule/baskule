# Maintain Baskule's T3 Code fork

Baskule uses [T3 Code](https://github.com/pingdotgg/t3code) under its MIT license.
Keep `LICENSE` and third-party notices. [Source provenance](../source-provenance.json)
records the upstream source and licenses. The root [build guide](../docs/building.md)
and [development workflow](../docs/development-workflow.md) cover the complete repository.

Upstream base: T3 Code `v0.1.17` (`7d83e0cad934e53da313b1e4e410695d9706669d`).
The [stable release](https://github.com/pingdotgg/t3code/releases/tag/v0.1.17) was published on December 19, 2026.

## Build and run

From the repository root, install the pinned tools and both workspaces' dependencies:

```sh
scripts/worktree setup
source scripts/env.sh
```

Run `scripts/check plan` from the repository root to select checks for your change.

The root workspace and `app/` have separate lockfiles. Run application package commands
from `app/`. For example, build the web client and Node server:

```sh
cd app
pnpm exec vp run --filter @t3tools/web --filter t3 build
```

`app/pnpm-workspace.yaml` enables pnpm's global virtual store so worktrees share resolved
dependency graphs. Its `supportedArchitectures` includes Linux x64 glibc dependencies for
the AppImage build. The four mobile module entries resolve the app's `workspace:*` native
dependencies for Expo autolinking and packaging.

Before running the local Baskule app or checks that import SpaceCell, run
`scripts/worktree runtime` from the repository root. Rerun it after changing `app/`.
Focused unit checks that do not import SpaceCell need no runtime build.

Use isolated development state. For a standalone Node server, run from an empty working
directory and pass an explicit `--base-dir`. From the repository root:

```sh
mkdir -p .run/t3-dev/cwd .run/t3-dev/home
BASKULE_ROOT="$PWD"
cd .run/t3-dev/cwd
T3CODE_TELEMETRY_ENABLED=false node "$BASKULE_ROOT/app/apps/server/dist/bin.mjs" serve \
  --host 127.0.0.1 --port 47080 --base-dir "$BASKULE_ROOT/.run/t3-dev/home"
```

Keep development databases, credentials and test homes separate from installed application
state. Never start tests or a development server against an installation's data directory.
Do not set `VITE_HTTP_URL` or `VITE_WS_URL` for development: Vite proxies application routes
on the same origin, and fixed origins break remote clients.

Run focused tests from the package that owns them, for example:

```sh
cd app/apps/server
pnpm test src/auth/BaskuleNoAuth.test.ts
```

Use a disposable `HOME` when a test reads user configuration. Web unit tests default to
`VITE_BASKULE_UI=0`; Baskule-specific tests enable their own flags. Native packages require
separate platform verification. See the [Android guide](apps/mobile/BASKULE-ANDROID.md).

## Supported product scope

Pi is the bundled agent driver. The SpaceCell embeds Pi 1.7.0 and supplies the model
selected in the installation's settings.

Baskule includes chat, files, search, approvals, shared-space authorship, scheduled tasks,
side chats and a shared browser. Hosted chat controls include pinning, snoozing and unread
state. Generic Git operations and local diffs remain in the Node runtime; the SpaceCell
policy disables Git RPCs and server-container terminals. Local-commit review requires Node.

In a shared space, Escape stops only a run the reader started. Anyone allowed to operate the
chat can still use the Stop button. Upstream's shortcut assumes one person per server.

The per-space computer browser loads operator-provided unpacked extensions from
`BASKULE_BROWSER_EXTENSIONS`. Its native viewers attach with the active space connection
and revoke streams and acquired files when the account or space changes.

Baskule excludes linked environments and remote delegation, issue triage, port scanning,
developer-server discovery, remote browser tunnels, port forwarding, Simlock pools, forge PR
workflows, publishing and review UI, GitHub app sign-in, external secret providers, beta workflows,
external MCP event feeds, agent feedback, custom desktop frontends, Home Screen widgets, voice notes sent
to a model as audio, and T3 commercial plans and fleet channel switching.
Generic native connection and pairing contracts remain available.

Thread groups and background compaction are upstream Labs betas behind server settings, off by default.
Members cannot change server settings in a space, so hosted spaces run without them until an operator
setting exists. Background compaction also stays off for the embedded Pi: its prepared copy would sit
outside the session files a space stores, and its model use would not be metered. Desktop thread windows
are a Labs option on the device. They share the main window's account and spaces and close when either goes.

Uploads are limited to 100 MB. A Node server reached directly may accept files up to 2 GiB; spaces and
servers behind front authentication never offer or accept that limit (`src/baskule/directUploads.ts`).
Scheduled-task gate scripts run on the server host, so spaces refuse them and clients hide them there.
Pi can suggest the next prompt on a Node server. Spaces turn the setting off and their embedded Pi ignores
it, because each suggestion is a model call that no member asked for and no one is billed for.

Pasted API keys become chips only on Node servers, where the agent can read the saved file. A space's agent
runs on another computer, so spaces refuse `secrets.storePasted` and do not advertise it. Links opened from a
terminal's `BROWSER` need a server terminal, which spaces do not have. Agents may rearrange sidebar rows
through `t3_theme_set` on Node servers; spaces do not offer the theme tools, because the layout applies to everyone.

Baskule's plugin installation and member permissions control hosted tools. The upstream MCP
gateway and per-agent MCP server setup are excluded. Pi sessions receive credentials for Baskule's
MCP endpoint.

The mobile client uses Baskule server accounts and space registrations. It supports authenticated
attachment and browser downloads through the native share sheet. Operators can configure their own
EAS project and OTA update source. Baskule builds disable T3 cloud sign-in, relay accounts and mobile
telemetry.

Tool calls default to hidden through the shared client visibility setting. Explicit saved
choices are preserved, including settings saved by 0.5.3. The working shelf defaults off
so a chat stays in place when the user sends a message. Upstream screen-reader announcement levels
remain available. Web, desktop, and mobile use the released General Translation format, including Polish.
Baskule retains Dutch and Italian and validates the installed catalogs offline.
The upstream performance runners require forge fixtures and non-Baskule providers.
Baskule keeps its render report and repository performance journeys.

## Authentication and telemetry

Hosted SpaceCells use `BASKULE_AUTH_MODE=front`. The platform authenticates requests,
passes identity to the cell and binds WebSocket tickets to that identity.

`BASKULE_AUTH_MODE=none` is for an operator-controlled access boundary. Anyone who can reach
the server acts as the owner (terminals and access management excluded), even with missing
or unusable credentials. Restrict access with network controls or an authenticating proxy.
Origin checks remain enabled, but do not replace access control. This mode excludes
server-container terminals, source-control writes, preview operation, relay access,
access changes, provider management and environment maintenance. The shared session
survives revocation so a client cannot lock every device out. Browser-session and OAuth
bootstrap endpoints accept arbitrary credentials in this mode. Other auth-mode values
retain their normal authentication behavior.

Telemetry defaults off in CI and when `BASKULE=1` or `BASKULE_AUTH_MODE` is set.
`T3CODE_TELEMETRY_ENABLED` overrides that default. Set it to `false` in deployments to
also disable relay tracing, which reads that variable directly.

## Integration points

The platform's `SpaceCell` owns T3 and the embedded Pi runtime in one cell.
Keep one shared SQL client, the multiplexed alarm and the same-cell agent request needed
for native I/O ownership on workerd. See the [embedded runtime guide](../platform/src/agent/README.md).

The workerd integration lives in `apps/server/src/baskule/workerd/`:

- `spaceServer.ts` assembles the server layers; `doSqlClient.ts` adapts cell SQLite.
- `fileSystem.ts` stores server state in cell SQLite. `computerFs.ts` routes workspace files to computerd.
  The Space filesystem preserves its errno in the Effect error cause. It returns `EISDIR` for
  directory handles; upstream's `atomicWrite.ts` logs a failed directory sync once the rename has landed.
- `transport.ts` and `routes.ts` handle HTTP and WebSockets with an explicit route policy.
- `shims/` and `trim/` replace Node-only services at bundle time through `build.mjs`.
  The terminal adapter preserves upstream's service and layer signatures while refusing
  local terminal operations. The btrfs attribute helper is inert because SpaceCell SQL owns
  its storage; app directories do not contain a host SQLite database to mark No_COW.
  Hosted composition omits Node provider-process ownership and systemd scopes because the
  embedded agent runs in the cell and executable tools run on its computer.
  Trimmed modules must keep the exports and service keys their callers use.

`apps/server/src/baskule/rpcPolicy.ts` defines hosted commands. It disables settlement,
limits project mutation to pin and archive, and filters MCP tools before registration.
Authorship is stamped at the RPC boundary. `BASKULE_SCRATCH_ROOT` selects chat folders and
`BASKULE_WEBHOOK_BASE` selects the webhook path. Word streaming is enabled in Baskule mode;
`BASKULE_STREAMING=paragraph` selects upstream paragraph streaming.

The upstream compact shell and settings streams are negotiated per client. Compact shell rows and
patches carry the platform author. Clients that omit the new options still receive the full
protocol-2 payload. Hosted environment labels continue to identify the active space.

Web product flags live in `apps/web/src/baskule/flags.ts`. `VITE_BASKULE_UI=0` disables the
Baskule UI switches in the retained client code; it does not restore excluded features.
`VITE_BASKULE_HOSTED=1` enables platform login and one environment per space at `/s/<id>/`.
Baskule UI modules live under `apps/web/src/baskule/`; integration comments identify edits
in upstream files. Keep flags and actual RPC capabilities aligned.

The browser wait adapter retains the released Baskule `loadState` condition by checking
`document.readyState` inside upstream’s bounded wait.

Cancelling a delegated task preserves separately queued follow-ups in the held state.
This keeps the Baskule 0.6.0 queue contract so those turns can be resumed or cancelled
independently.

Voice input uses upstream's shared recording session, dictation controls, and browser PCM capture.
The operator-owned transcription route controls voice access and credentials.
Baskule excludes upstream speech playback and hosted speech-provider setup.
The hosted web client uses the browser's default microphone and sends finished recordings to
`/api/baskule/transcriptions` when the account has voice input. A recording finishes in the draft
where it started. It stops with a notice before it would exceed the route's 25 MiB limit. Baskule removes upstream's web voice settings and transcription setup UI.
Mobile uses the same platform route and keeps
**Settings → Voice** for microphone access and the recorder's preferred-microphone order.
Saved speech settings still decode. The Apple Speech helper and native IPC are omitted.

SpaceCell's bundled Pi extension recognizes its own SDK tools for approval decisions. File edits
are checked against the real workspace on the space's computer, using the same isolation boundary
as the tool that performs the edit.

General Translation resolves client copy from checked-in catalogs. The browser and desktop
renderer migrate the released language cookie or local storage value into client settings.
Mobile adopts the old AsyncStorage preference into its preferences database. Automatic selection
follows the device language order. Native permission descriptions come from the mobile catalog
at build time. See the [localization guide](../docs/localization.md).

The workerd Pi spawner uses the same-cell agent route. Pi keeps its session JSONL
under T3's home in SQLite and uses the existing computerd service for shell and
file tools. The [embedded runtime guide](../platform/src/agent/README.md) records
the runtime boundary and its local checks.

## Take a new upstream release

Follow [Upgrade the T3 Code base](../docs/upstream-upgrades.md).
Start from the complete new stable upstream release and selectively reapply the
Baskule behavior still needed from the latest `origin/main`. Adapt retained changes
to upstream's current design and remove custom implementations that upstream replaces.
Disable or remove unwanted product features as explicit changes to the new base.

Keep the release summary short and grouped by product area. Confirm the stable
release and explain the gap first. Report only changes included in the released tag.
The guide covers migration checks, integration boundaries, verification, and PR review.

### Bundle-time customizations

Revalidate these customizations when T3, Effect or embedded Pi changes:

- `hostedComposition.mjs` rewrites upstream `server.ts` at complete Layer expressions for
  ProviderRegistry, keybindings/theme, command readiness, speech storage, native telemetry,
  host power, managed endpoints, and analytics. The speech store also exposes `link` and
  `linkedFrom`; hosted mutations refuse local files and queries report absence. `hostedTrims.ts`
  retains the hosted service keys;
  `hostedLayers.ts` keeps per-Space acquisition and readiness policy.
- The same plugin rewrites `environment/ServerEnvironment.ts` at machine-kind detection and
  `environment/ServerEnvironmentLabel.ts` at the friendly-host probe. Upstream label normalization
  and its hostname/cwd fallback remain. Cells use their adapter hostname without host probes.
- It rewrites `auth/McpOAuth.ts` at signer construction and both sign/verify calls.
  `deferredService.ts` captures Space dependencies, caches successes only, and owns first-use resources.
  ProviderRegistry, EnvironmentTheme, and OAuth signing use it; lifetime services remain eager.
- It drops the synchronous process-exit log flush and its Node filesystem import from
  `packages/shared/src/observability.ts`. Spaces use the injected filesystem for asynchronous flush and close.
- `sharedHttpCodecs.mjs` rewrites Effect 4.2.0's `dist/http-api/HttpApiBuilder.js` at
  `handlerToHttpEffect` and its middleware/error boundaries. Only schema factories are shared.
  Request redaction stays in the upstream request handler.
  The reviewed factory body, declarations, and file match are guarded; inspect the complete lifted
  body before updating its fingerprint. Request contexts and handlers remain per Space.
- Direct `baskule:` edits in `serverActivation.ts` park scoped children without a parent handshake.
  `serverRuntimeStartup.ts` exposes recorded recovery failure to the hosted readiness adapter.

Both rewrite plugins require every target to be visited. The hosted build treats missing namespace
exports as errors. Run their bundle fixtures, the activation/startup suites, and a minified Space
journey after changes. The startup/retention design is tracked in
[#87](https://github.com/baskule/baskule/issues/87).

### Migration boundary

The T3 migration head in Baskule is **163**. The manifest skips 065 (Codex), 070–072
(linked environments), 097, 103 and 109 (issue trackers), 108 (agent feedback),
110, 113–115 and 117–119 (workflows), 120 (linked environments), 121 (agent feedback), 122, 123, 125 and 131 (workflows), 141 (thread handoff), 143 (issue trackers), 147, 154–156 and 158
(workflows), 148 and 149 (Home Screen widgets), and 153 (provider usage). Upstream's 164 (session import) sits above
the head and is also omitted. Preserve recorded IDs and omissions.
A future implementation of an excluded feature must add any required schema
above the then-current head. The migrator skips lower IDs even when absent from
the ledger. Do not add empty migrations or reuse a recorded ID.

Migrations 104–107, 111, 112 and 116 add project and task-folder metadata,
indexes for turn and history reads, worktree layout approval storage, and fork
history membership. Migration 124 indexes existing PR references. Migrations 126–130 preserve
pending scheduled outcomes, index scheduled prompts and restart continuations, persist pending
settle scripts, and clean the message search index. Migration 132 drops the unused command-receipt sequence index. Migration 133 strips unserved tool-output image bytes from projections and events while keeping their file references.
Migration 134 indexes link labels again in the message search text. Migration 135 adds the nullable gate script to scheduled tasks.
Migrations 136–163 mostly add or rebuild indexes for effect claiming and pruning, thread lists, history reads,
guest shares, webhook tasks and forks. Three change stored rows: 144 adds the send mode and queued flag to
scheduled tasks, 161 counts each chat's history items in a new table, and 163 stores and indexes Chinese,
Japanese and Korean letter pairs so short words in those scripts can be found. 161 and 163 read existing
history once, so the first start after the upgrade takes longer on large databases.
The [release compatibility manifest](packages/contracts/release-compatibility.json)
sets the minimum supported client and server versions to 0.6.0. The first workerd release
starts with empty storage. See the [deployment steps](../docs/runtime.md) for existing installations.

The retention worker physically purges previously deleted chats. Take an installation backup before upgrading to preserve the previous layout and any deleted chat data the retention worker has yet to purge.

Schema and data-layout changes need forward migrations for released installations. Changes that
cannot migrate need maintainer approval and documented deployment steps. Operations on an existing
installation, including deployment, restart or data removal, require its operator's authorization.
