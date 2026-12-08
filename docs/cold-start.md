# Space cold starts

Space startup pays for JavaScript compilation, module evaluation, service construction, and database work. The native frontend routes Control and Space requests to the backend worker. Control and Space can still share a cell isolate, so synchronous T3 work can delay Control requests.

## Minification and diagnostics

Both hosted build stages disable esbuild's `keepNames`. Name preservation adds `Object.defineProperty` calls to functions and classes, including schema factories called repeatedly during import. Removing those calls reduces initialization work as well as bundle bytes. The T3 and platform stages need the same setting because a later build retains an earlier build's name helpers.

Minified native stack frames have shorter function labels. Stack capture and positions in the deployed bundle remain available (no source maps), and Effect's explicit operation names remain unchanged. This is a deliberate diagnostic tradeoff. For readable local identifiers, rebuild T3 without `--minify`, then build the platform without `BASKULE_MINIFY=1`.

The local tracer formats failures when it records a sampled span. It also redacts a sampled failure before handing it to a supplied tracer delegate. Ending an unsampled span retains its cause without formatting its logical stack, including when an OTLP delegate is configured. Trace-file serialization still redacts URL credentials. Exported errors and recorded errors keep their diagnostic messages and stacks.

## Idle alarms and durable work

A stale agent alarm checks durable work before it creates the agent or imports T3's shared SQL client. A busy marker requires recovery. Pending outbox records or completed, unreported assistant messages with stored usage context also require the agent, even when no turn is busy. A resident or starting agent continues through its normal alarm handler.

The check reads the existing native SQLite connection. It creates no tables or additional SQL clients. The Space alarm still runs, and the multiplexed alarm still claims and completes each owner's work. Scheduled work, active-run recovery, and usage retries retain their existing paths.

## Measurement boundaries

Measure client elapsed time through a complete authenticated shell or chat RPC. Check the returned project, thread and run state. Record whether the same process, the same object and the same cache survive between samples. Starting a workerd process includes module loading and may include bucket restoration. Waking an object in a running process can reuse the loaded modules and local storage.

Use private disposable state and the fake LLM. Keep bundle hashes, alarm state, sample count and raw results under ignored `.run/evidence/`. The [development workflow](development-workflow.md) lists focused functional checks.

## Hosted construction and first use

The hosted build substitutes a narrow composition into the upstream server. ProviderRegistry,
EnvironmentTheme, and the MCP OAuth signer acquire on first use through `deferredService`.
Each captures its constructing Space's dependencies, shares concurrent acquisition, caches only
success, and closes resources with that Space. Failed acquisitions retry on the next use.
No acquired context, settings, identity, SQL client, or credentials are shared between Spaces.
SecretRequests stays eager so its boot sweep expires saved secret files and its hourly sweep
runs under the space server scope. Recovery, scheduling, usage, and storage cleanup remain eager.

The hosted keybinding service provides the compiled defaults for the managed empty configuration.
It does not watch or backfill the file; existing RPC policy refuses mutations. Analytics stays
inert under the managed configuration. Native resource telemetry reports unavailable, host power
retains its unknown state and client activity policy, and Connect remains unconfigured. Native
speech files cannot be installed in a Space; transcription continues through the front service.
Environment construction uses the adapter hostname instead of probing host files or processes.
These adapters retain their service keys, supported behavior, and authorization boundaries.

`sharedHttpCodecs.mjs` reuses immutable schema-only codec closures across Spaces in one isolate.
Handlers, middleware, contexts, and request state remain per Space. Build guards require every
rewrite target, complete source anchors, and the reviewed codec factory body. Missing namespace exports fail the hosted build.

Descriptor and session reads can proceed while startup recovery is pending, and propagate a
recorded recovery failure. Other HTTP routes and RPC commands retain command readiness gates.
Descriptor latency therefore excludes command readiness; use the authenticated shell boundary
above. First use and first chat can repay deferred work, so construction time alone proves no
end-to-end gain.

The activation helper registers and parks a scoped child immediately behind the persistent gate,
without a second parent handshake. This also applies to Node. Closing the scope interrupts parked
children, and the gate still prevents due work from running before recovery.

## Returning-cell initialization

T3 compares the complete stored migration history with its manifest. An exact match skips preview
reconciliation and the migrator transaction. Control similarly compares every bundled journal
timestamp. Any mismatch takes the original migration path, including collision checks.
Authentication mode and Everyone-group bootstrap writes run only when their records are missing.

Existing filesystem tables avoid repeated DDL. Managed settings and keybindings retain identical
contents. Front-session upserts and Space recovery-status writes run only when their inputs change.
Authentication, authorization, revocation, startup recovery, and alarm deadlines retain their
existing durable paths. No schema marker, data-layout change, credential cache, or extra SQL client
is introduced. The multiplexed alarm runs per SpaceCell.

## Wake after eviction

Workerd shares the evaluated backend modules across objects in one process. Baskule constructs the T3 services, SQL client and Pi runtime again for each activated space. A local wake can reuse the database on that node. A different node restores it from the bucket. [Runtime design](runtime.md)
