# Baskule application

This tree follows upstream T3 Code. Use the [Baskule guide](../AGENTS.md) for stack setup, test data, verification environments and contributions. The [internal docs](docs/internals/) describe the upstream architecture.

## Isolation

Use disposable data. Never start a server against live T3 user data or write to it. Only stop a process you started and identified by its captured PID. Avoid pattern-based process termination. Keep dev traffic single-origin through the Vite proxy. Setting `VITE_HTTP_URL` or `VITE_WS_URL` can bake localhost into remote clients.

## Affected surfaces

Check the entry points, clients and connection modes affected by a change. Consider the reverse action, shared contracts, permissions and localization. Web, Electron and React Native can expose the same capability through different routes. Service methods can also serve scheduled tasks and MCP. Check translation keys with `vp run i18n:check`.

## Verification

Choose evidence that exercises the failure. Use focused tests for backend behavior and real browser interactions for layout, input and rendering. `vp test run <files>` selects tests. `vp run check <paths>` loads the Effect-aware lint and type checks. [Testing](docs/internals/15_testing.md) covers test conventions and resource cleanup.

The server commits commands before side effects finish. Await the relevant event or drain the effect worker. Use controlled clocks for timing, and dispose browser fixtures and resources even when assertions fail.

## Where code lives

- `apps/server` - WebSocket, orchestration, providers, checkpointing. Effect-heavy: read [Effect services](docs/internals/02_effect-services.md) before adding server code, and `.repos/effect/LLMS.md` for the Effect library itself.
- `apps/web` - React/Vite UI. `apps/desktop` wraps it, `apps/mobile` is React Native.
- `packages/contracts` - Effect/Schema contracts plus small derived helpers. No heavy runtime logic.
- `packages/shared` - shared runtime utils, subpath exports, no barrel.
- `packages/client-runtime` - client code shared by web and mobile.
- `.repos/` - vendored read-only references. Prefer their patterns over invented ones. Never edit or import from them. Sync with `vp run sync:repos` when bumping the matching dependency. If it is missing (sparse checkout), read a file with `git show origin/main:.repos/<path>`.

## Implementation boundaries

- Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb.
- Client mutations use `createEnvironmentRpcCommand`. Add protected methods to `CLIENT_GUARDED_RPC_SCOPES` in contracts and use the command's `permissionAtom` for UI availability. Grants are checked at execution against the destination environment; the server remains authoritative. Keep raw RPC clients inside `rpc/`, and extend the permission behavior tests when adding a protected method.
- Server features are services; transports stay thin. A `ws.ts` RPC handler, HTTP route, or MCP tool decodes input, calls one service method, and maps errors. See [Effect services](docs/internals/02_effect-services.md).
- `apps/web/src/components/ui` exports own their look. Pick a `variant` or `size`; do not restyle one with `className`. If none fits and the look is a generic concept, add a variant to the component; a look that belongs to one feature stays in that feature's own component, not in `components/ui`. Layout classes (width, flex, margin, position) belong on the parent. `shadcn/no-restyle` fails lint on violations. See [Web UI](docs/internals/10_web-ui.md).
- Reusable Effect functions use `Effect.fn("Service.operation")` with a stable span name, not a
  function wrapping `Effect.gen`. Keep `Effect.gen` for inline programs and layer construction.
  Use `Effect.fnUntraced` only when spans would be too frequent (stream chunks, per-event
  projection, tight loops) or duplicate an existing tracing boundary; explain that choice nearby.
  Named `Effect.fn` creates a span; the unnamed form does not. Preserve existing span names and
  options, and pass combinators as additional function-builder arguments.
- Derive UI state where possible. Effects that synchronize with external systems need a reason under the project's lint rules.
- Avoid continuously repainting animations on long-lived surfaces.
