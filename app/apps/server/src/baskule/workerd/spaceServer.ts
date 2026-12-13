import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
// oxlint-disable effecttsgo/global-fetch, effecttsgo/global-date -- workerd lifecycle callbacks use native platform I/O and timestamps.
import * as DocumentText from "../../provider/DocumentText.ts";
import { BaskulePushHost, currentPushNotification } from "../push.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import {
  loadShellUnlessResumable,
  loadSubscriberShellSnapshot,
  projectIdentitiesDigest,
} from "../../orchestration-v2/ShellStream.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import { OrchestrationEffectWorkerV2 } from "../../orchestration-v2/EffectWorker.ts";
import type { PushNotification } from "@t3tools/contracts/baskulePush";
type BrowserSocket = WebSocket & { accept(): void };
declare const WebSocketPair: { new (): { 0: BrowserSocket; 1: BrowserSocket } };
import { endpoint as browserEndpoint, stateLayer as browserStateLayer } from "../browser/remote.ts";
// baskule: one T3 runtime per SpaceCell; all configuration and runtime state belong to that space.
// - Shared DO SQL via InjectedSqlClient; DO home/chat records and computerd files via FileSystem.
// - Captured HTTP/WebSocket transport; front identity auth; RPC and route allowlists; no host processes.
// - Pi uses the same-cell agentFetch. SpaceCell owns boot, keepalive, multiplexed alarms and disposal.
import "./runtimeGlobals.ts";
import { makeRuntimeScheduler } from "./runtimeScheduler.ts";

import { BASKULE_PI_JOB_MESSAGE_PREFIX } from "@t3tools/contracts/baskule";
import {
  CommandId,
  ExecutionEnvironmentDescriptor,
  MessageId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ShellResumable,
  ThreadId,
} from "@t3tools/contracts";
import { PiMcpAppFetch } from "@t3tools/provider-pi/server";
import { makePiSpawner } from "./piSpawner.ts";
export { makePiSessionFiles } from "./piSessionFiles.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Scheduler from "effect/Scheduler";
import * as Stdio from "effect/Stdio";
import * as Queue from "effect/Queue";
import * as Terminal from "effect/Terminal";
import { Etag, FetchHttpClient, HttpPlatform, HttpRouter } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import * as SessionStore from "../../auth/SessionStore.ts";
import { revokeFrontSessions } from "../../auth/BaskuleFrontAuth.ts";
import * as CloudLink from "../../cloud/CloudLink.ts";
import * as HostedTrims from "./hostedTrims.ts";
import * as RelayTracing from "../../cloud/relayTracing.ts";
import * as ServiceLauncherClient from "../../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as ThreadMessageIntake from "../../orchestration-v2/ThreadMessageIntake.ts";
import * as ProcessRunner from "../../processRunner.ts";
import {
  layerApplicationObservability,
  layerMakeRoutes,
  layerRuntimeDependencies,
} from "../../server.ts";
import * as ServerActivation from "../../serverActivation.ts";
import * as ServerRuntimeStartup from "../../serverRuntimeStartup.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { BASKULE_IDENTITY_HEADER, parseBaskuleIdentity } from "../identity.ts";
import type { AttachmentFsSync } from "../attachmentFs.ts";
import * as WorkspaceLeases from "../../workspace/workspaceLease.ts";
import { HostFileSystem } from "../HostFileSystem.ts";
import { InjectedSqlClient, isCurrentInjectedSchema } from "../BaskulePersistence.ts";
import * as McpDeferredRegistrations from "../mcpDeferredRegistrations.ts";
import { BASKULE_POLICY, BaskuleRpcPolicy } from "../rpcPolicy.ts";
import { makeComputerFs } from "./computerFs.ts";
import * as DoSql from "./doSqlClient.ts";
import { makeSpaceFileSystem, type SpaceAttachmentFiles } from "./fileSystem.ts";
import { makeHostFileSystem } from "./hostFileSystem.ts";
import { managedModelSelection, managedSettingsJson } from "./managedSettings.ts";
import { classifyRoute } from "./routes.ts";
import { handleUpgrade, makeTransport } from "./transport.ts";

/** Where the cell keeps T3's home, and where the space computer keeps chats. */
/** T3's home of each space, `${SPACES_HOME}/<spaceId>`: unique per space within an isolate. */
export const SPACES_HOME = "/baskule/spaces";
export const SANDBOX_ROOT = "/sandbox";
export const CHATS_ROOT = "/sandbox/space/chats";

export interface SpaceServerConfig {
  readonly push?: {
    deliver: (notification: PushNotification, environmentId: string) => Promise<void>;
    changed: () => Promise<void>;
  };
  readonly spaceId: string;
  readonly storage: DoSql.DoSqlStorage;
  readonly attachments: SpaceAttachmentFiles;
  /** Shared with embedded Pi: one SQLite connection must have one transaction gate. */
  readonly database?: DoSql.DoSqlClient;
  readonly agentFetch: (request: Request) => Promise<Response>;
  readonly computerdUrl?: string | undefined;
  readonly computerdToken?: string | undefined;
  /** OTLP/HTTP traces endpoint for this server's spans; undefined: no export. */
  readonly otlpTracesUrl?: string | undefined;
  readonly llmModel: string;
  readonly llmProviderId: string;
  readonly logLevel?: "Debug" | "Info" | "Warn" | "Error" | undefined;
  /** Called with a socket's close function when it opens; returns the release for its close. */
  readonly onSocketOpen?: (() => () => void) | undefined;
  readonly waitUntil: (promise: Promise<unknown>) => void;
  /** The app's public origin (first of PUBLIC_ORIGINS), for absolute webhook URLs; else relative. */
  readonly publicOrigin?: string | undefined;
}

export interface SpaceSocket {
  readonly userId: string;
  readonly sessionId: string;
  close(code: number, reason: string): void;
}

export interface SpaceServer {
  readonly bootMs: number;
  readonly sqlStats: DoSql.DoSqlStats;
  /** A request with the `/s/<spaceId>` prefix already stripped by the Worker. */
  fetch(request: Request): Promise<Response>;
  sockets(): ReadonlyArray<SpaceSocket>;
  /** Revokes the T3 sessions of a user or Worker session, and closes their sockets (4401). */
  revoke(target: {
    readonly userId?: string;
    readonly sessionId?: string;
  }): Promise<{ readonly revoked: number; readonly closed: number }>;
  /** Runs that are not finished (preparing, queued, starting, running, waiting). */
  activeRuns(): number;
  isPushCurrent(eventId: string, threadId: string): Promise<boolean>;
  drainPushEffects(): Promise<void>;
  /** The next time a scheduled task or a snoozed chat is due, in epoch ms. */
  nextWakeAt(): number | null;
  /** Stops every thread with an active run. Returns the number of threads stopped. */
  stopActiveRuns(reason: string): Promise<number>;
  /**
   * Returns the chats whose snooze is due to the inbox (unsnoozed and marked unread), so every member and device sees
   * them back, including when no client was connected at the due time (the host calls this from its alarm).
   */
  wakeDueSnoozes(): Promise<number>;
  wakePiJob(job: {
    readonly id: string;
    readonly chatId: string;
    readonly author: { readonly id: string; readonly name: string };
    readonly exit: number;
  }): Promise<void>;
  /** Interrupts every fiber and releases the runtime; the storage is kept. */
  dispose(): Promise<void>;
}

const ACTIVE_RUN_STATUSES = ["preparing", "queued", "starting", "running", "waiting"] as const;
const REVOKED_CLOSE_CODE = 4401;

const noTerminal = Layer.succeed(
  Terminal.Terminal,
  Terminal.make({
    size: Queue.unbounded<Terminal.Size>(),
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    readInput: Effect.never,
    readLine: Effect.never,
    display: () => Effect.void,
  }),
);

const serverConfigFor = (
  baseDir: string,
  logLevel: ServerConfig.ServerConfig["Service"]["logLevel"],
  attachmentFs: AttachmentFsSync | undefined,
  traces: { readonly otlpTracesUrl: string | undefined; readonly spaceId: string },
) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined, {
        baseDirIsExplicit: true,
      });
      if (attachmentFs) {
        yield* ServerConfig.ensureServerDirectories(paths, attachmentFs);
      } else {
        const files = yield* FileSystem.FileSystem;
        yield* files.makeDirectory(paths.stateDir, { recursive: true });
      }
      return ServerConfig.ServerConfig.of({
        ...paths,
        ...(attachmentFs ? { attachmentFs } : {}),
        // With export on, every Info span also passes through the local trace file: keep it in the
        // cell's memory (/tmp) instead of its replicated SQLite.
        ...(traces.otlpTracesUrl ? { serverTracePath: "/tmp/server.trace.ndjson" } : {}),
        logLevel,
        // Exported spans need Info; without export, only warnings reach the small local trace file.
        traceMinLevel: traces.otlpTracesUrl ? "Info" : "Warn",
        // Without timing, Effect stamps every span 0..1 ns: exported spans would have no time.
        traceTimingEnabled: traces.otlpTracesUrl !== undefined,
        traceBatchWindowMs: 1000,
        // Logs live in DO SQLite with the rest of T3's home: keep them small.
        traceMaxBytes: 256 * 1024,
        traceMaxFiles: 2,
        otlpTracesUrl: traces.otlpTracesUrl,
        otlpMetricsUrl: undefined,
        otlpLogsUrl: undefined,
        otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
        otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
        otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
        // Every space reports as its own host in the trace backend.
        otelEnvironment: {
          ...OtelEnvironment.none,
          resourceAttributes: { "host.name": `space-${traces.spaceId}` },
        },
        mode: "web",
        port: 443,
        host: undefined,
        cwd: baseDir,
        baseDir,
        staticDir: undefined,
        devUrl: undefined,
        devAllowedOrigins: [],
        noBrowser: true,
        startupPresentation: "headless",
        desktopBootstrapToken: undefined,
        autoBootstrapProjectFromCwd: false,
        logWebSocketEvents: false,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      });
    }),
  );

export const createSpaceSqlClient = (storage: DoSql.DoSqlStorage): Promise<DoSql.DoSqlClient> =>
  Effect.runPromise(DoSql.make(storage), { scheduler: new Scheduler.MixedScheduler("sync") });

const encodeDescriptor = Schema.encodeSync(Schema.toCodecJson(ExecutionEnvironmentDescriptor));
const encodeShell = Schema.encodeSync(
  Schema.toCodecJson(
    Schema.Union([OrchestrationV2ShellHttpSnapshot, OrchestrationV2ShellResumable]),
  ),
);

/** Reuse the same persisted environment ID and descriptor as the live server. */
export const readSpaceDescriptor = async (
  request: Request,
  storage: DoSql.DoSqlStorage,
  spaceId: string,
): Promise<Response> => {
  const baseDir = `${SPACES_HOME}/${spaceId}`;
  const files = makeSpaceFileSystem({
    storage,
    baseDir,
    sandboxRoot: SANDBOX_ROOT,
    chatsRoot: CHATS_ROOT,
    computer: undefined,
  });
  const host = Layer.mergeAll(
    Layer.succeed(FileSystem.FileSystem, files.fileSystem),
    Layer.succeed(BaskuleRpcPolicy, BASKULE_POLICY),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      makePiSpawner(async () => new Response(null, { status: 404 })),
    ),
    Path.layer,
    NodeCrypto.layer,
  );
  const config = serverConfigFor(baseDir, "Warn", undefined, { otlpTracesUrl: undefined, spaceId });
  const descriptor = await Effect.runPromise(
    Effect.flatMap(
      ServerEnvironment.ServerEnvironment,
      (environment) => environment.getDescriptor,
    ).pipe(
      Effect.provide(
        ServerEnvironment.layer.pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(config),
          Layer.provide(host),
        ),
      ),
    ),
    { scheduler: new Scheduler.MixedScheduler("sync") },
  );
  return request.method === "HEAD"
    ? new Response(null, { headers: { "content-type": "application/json" } })
    : Response.json(encodeDescriptor(descriptor));
};

const shellReadLayers = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
  OrchestrationEventStore.layer,
);

/** Return the committed shell while the live server is asleep or starting. */
export const readSpaceShell = (
  request: Request,
  database: DoSql.DoSqlClient,
): Promise<Response | undefined> => {
  const query = new URL(request.url).searchParams;
  if (
    request.headers.get(ORCHESTRATION_PROTOCOL_HEADER) !== ORCHESTRATION_PROTOCOL_VERSION_TEXT ||
    !parseBaskuleIdentity(request.headers.get(BASKULE_IDENTITY_HEADER)) ||
    ["resumeFrom", "omitIdleSubagents", "omitOlderSettled"].some(
      (key) => query.getAll(key).length > 1,
    )
  )
    return Promise.resolve(undefined);

  const sql = database.client;
  const answer = Effect.gen(function* () {
    const tables = yield* sql`SELECT name FROM sqlite_master WHERE type = 'table'
      AND (name IN ('effect_sql_migrations', 'orchestration_events') OR name LIKE 'orchestration_v2_%') LIMIT 1`;
    if (tables.length === 0) {
      return Response.json(
        encodeShell({
          schemaVersion: ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
          snapshotSequence: 0,
          projects: [],
          threads: [],
          archivedThreads: [],
        }),
      );
    }
    if (!(yield* isCurrentInjectedSchema())) return undefined;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const resumeFrom = Number(query.get("resumeFrom") ?? Number.NaN);
    const result = yield* loadShellUnlessResumable({
      events,
      resumeFrom: Number.isSafeInteger(resumeFrom) && resumeFrom >= 0 ? resumeFrom : undefined,
      loadSnapshot: loadSubscriberShellSnapshot({
        sql,
        listShellIndex: projection.listActiveShellIndex(),
        readThreads: (threadIds) =>
          projection.readShellSnapshot({ location: "active", ...(threadIds && { threadIds }) }),
        listProjects: projects.listShells(),
        latestSequence: events.latestApplicationSequence,
        options: {
          omitIdleSubagents: query.get("omitIdleSubagents") === "1",
          omitOlderSettled: query.get("omitOlderSettled") === "1",
        },
      }).pipe(
        Effect.map(({ snapshot }) => ({
          ...snapshot,
          projectIdentities: projectIdentitiesDigest(snapshot.projects),
        })),
      ),
    });
    return Response.json(encodeShell(result));
  });
  return Effect.runPromise(
    answer.pipe(
      Effect.provide(
        shellReadLayers.pipe(Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql))),
      ),
    ),
    { scheduler: new Scheduler.MixedScheduler("sync") },
  );
};

const runtimeDependencies = layerRuntimeDependencies.pipe(
  Layer.provideMerge(DocumentText.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(ProcessRunner.layer),
  Layer.provideMerge(
    McpSessionRegistry.layer.pipe(
      Layer.provide(ServerEnvironment.layer.pipe(Layer.provide(ServerSecretStore.layer))),
    ),
  ),
  Layer.provideMerge(RelayTracing.layerServerRelayBroker),
);

const listening = Layer.effectDiscard(
  Effect.flatMap(ServerRuntimeStartup.ServerRuntimeStartup, (startup) => startup.markHttpListening),
);

export const createSpaceServer = async (config: SpaceServerConfig): Promise<SpaceServer> => {
  const startedAt = performance.now();
  const { client: sqlClient, stats: sqlStats } =
    config.database ?? (await createSpaceSqlClient(config.storage));
  const sqlLayer = Layer.succeed(SqlClient.SqlClient, sqlClient);

  const computer =
    config.computerdUrl && config.computerdToken
      ? makeComputerFs({
          baseUrl: config.computerdUrl,
          token: config.computerdToken,
          spaceId: config.spaceId,
        })
      : undefined;
  const baseDir = `${SPACES_HOME}/${config.spaceId}`;
  const files = makeSpaceFileSystem({
    storage: config.storage,
    baseDir,
    sandboxRoot: SANDBOX_ROOT,
    chatsRoot: CHATS_ROOT,
    computer,
    attachments: config.attachments,
  });

  // Installation-managed files are read-only to members; retain identical contents across boots.
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* files.fileSystem.makeDirectory(`${baseDir}/userdata`, { recursive: true });
      for (const [path, contents] of [
        [
          `${baseDir}/userdata/settings.json`,
          managedSettingsJson({
            sessionDir: `${baseDir}/userdata/pi/sessions`,
            model: config.llmModel,
            providerId: config.llmProviderId,
          }),
        ],
        [`${baseDir}/userdata/keybindings.json`, "[]"],
      ] as const) {
        const previous = yield* files.fileSystem.readFileString(path).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.undefined,
          ),
        );
        if (previous !== contents) yield* files.fileSystem.writeFileString(path, contents);
      }
    }),
    { scheduler: new Scheduler.MixedScheduler("sync") },
  );

  const fileSystemLayer = Layer.succeed(FileSystem.FileSystem, files.fileSystem);
  const hostFileSystem = makeHostFileSystem(files, baseDir, computer);
  const transport = makeTransport();
  const configProvider = ConfigProvider.fromEnvRecord({
    BASKULE: "1",
    BASKULE_AUTH_MODE: "front",
    BASKULE_SCRATCH_ROOT: CHATS_ROOT,
    // Public webhook URLs: `<origin>/hooks/<spaceId>/<taskId>/<token>` (the Worker forwards them
    // to `/api/hooks/…`). Relative to the app origin, which the cell does not know.
    BASKULE_WEBHOOK_BASE: `${config.publicOrigin ?? ""}/hooks/${config.spaceId}`,
    // The platform bridge routes this reserved host to the same cell without a listening socket.
    BASKULE_MCP_ENDPOINT: `http://baskule-space.internal/${encodeURIComponent(config.spaceId)}/mcp`,
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_HOME: baseDir,
  });
  const logLevel = config.logLevel ?? "Warn";

  const push = config.push;
  const platform = Layer.mergeAll(
    Layer.succeed(
      BaskulePushHost,
      push
        ? {
            changed: push.changed,
            deliver: async (notification) => {
              const environmentId = new TextDecoder()
                .decode(await files.primitives.readAll(`${baseDir}/userdata/environment-id`))
                .trim();
              if (!environmentId) throw new Error("Space environment identity unavailable");
              await push.deliver(notification, environmentId);
            },
          }
        : undefined,
    ),
    config.computerdUrl && config.computerdToken
      ? browserStateLayer({
          url: config.computerdUrl,
          token: config.computerdToken,
          spaceId: config.spaceId,
        })
      : Layer.empty,
    Layer.succeed(InjectedSqlClient, sqlLayer),
    Layer.succeed(BaskuleRpcPolicy, {
      ...BASKULE_POLICY,
      modelSelection: managedModelSelection({
        providerId: config.llmProviderId,
        model: config.llmModel,
      }),
    }),
    // T3's MCP tools are described on the agent's first /mcp request, not at boot.
    McpDeferredRegistrations.layer,
    Layer.succeed(HostFileSystem, hostFileSystem),
    sqlLayer,
    fileSystemLayer,
    WorkspaceLeases.layer,
    Path.layer,
    NodeCrypto.layer,
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, makePiSpawner(config.agentFetch)),
    Layer.succeed(PiMcpAppFetch, config.agentFetch),
    transport.layer,
    HttpPlatform.layer.pipe(Layer.provide(fileSystemLayer), Layer.provide(Etag.layer)),
    Etag.layer,
    Stdio.layerTest({}),
    noTerminal,
    FetchHttpClient.layer,
    ConfigProvider.layer(configProvider),
    Layer.succeed(References.MinimumLogLevel, logLevel),
  );
  const serverConfig = serverConfigFor(baseDir, logLevel, files.attachmentFs, {
    otlpTracesUrl: config.otlpTracesUrl,
    spaceId: config.spaceId,
  }).pipe(Layer.provide(platform));

  const activation = Deferred.makeUnsafe<void>();
  const routesReady = Deferred.makeUnsafe<void>();
  const routes = HttpRouter.serve(
    layerMakeRoutes.pipe(Layer.provide(ServiceLauncherClient.layer)),
    {
      disableLogger: true,
      routerConfig: { maxParamLength: 512 },
    },
  ).pipe(Layer.tap(() => Deferred.succeed(routesReady, undefined)));
  const app = Layer.mergeAll(routes, listening).pipe(
    Layer.provide(CloudLink.layer.pipe(Layer.provideMerge(HostedTrims.layerConnectReachability))),
    Layer.provideMerge(
      ServerRuntimeStartup.layerWithOptions({
        activate: Deferred.succeed(activation, undefined).pipe(Effect.asVoid),
        abort: (error) => Deferred.die(activation, error).pipe(Effect.asVoid),
        awaitAuxiliaryParked: Deferred.await(routesReady),
      }).pipe(Layer.provide(ServiceLauncherClient.layer)),
    ),
    Layer.provideMerge(runtimeDependencies),
    Layer.provide(Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation))),
    Layer.provide(layerApplicationObservability),
    Layer.provide(ServiceLauncherClient.layer),
    Layer.provide(ManagedPolicy.layer),
    Layer.provide(ProcessRunner.layer),
    Layer.provideMerge(serverConfig),
    Layer.provideMerge(platform),
    // Microtasks retain T3’s scheduler across native event boundaries.
    Layer.provideMerge(makeRuntimeScheduler()),
  );

  const scope = Scope.makeUnsafe();
  const built = await Effect.runPromiseExit(
    Layer.buildWithScope(app, scope).pipe(Effect.provide(Logger.layer([Logger.consolePretty()]))),
    { scheduler: new Scheduler.MixedScheduler("sync") },
  );
  if (Exit.isFailure(built)) {
    await Effect.runPromise(Scope.close(scope, built), {
      scheduler: new Scheduler.MixedScheduler("sync"),
    });
    throw new Error(`The space server failed to start: ${String(built.cause).slice(0, 2000)}`);
  }
  const context = built.value as Context.Context<never>;
  const captured = await transport.ready;
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.runPromiseWith(context as Context.Context<R>)(effect);

  const sockets = new Set<SpaceSocket>();
  const sql = (query: string, ...params: ReadonlyArray<unknown>) => {
    const rows: Array<ReadonlyArray<unknown>> = [];
    for (const row of config.storage.sql.exec(query, ...params).raw()) rows.push(row);
    return rows;
  };
  const activeStatuses = ACTIVE_RUN_STATUSES.map((s) => `'${s}'`).join(", ");

  const server: SpaceServer = {
    bootMs: Math.round(performance.now() - startedAt),
    sqlStats,
    fetch: async (request) => {
      const url = new URL(request.url);
      const upgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";
      // The Worker already checked session, membership and Origin. Retain identity on the
      // viewer socket so revocation closes the browser just like the main RPC connection.
      if (/^\/api\/preview-stream\/(ws|download|upload)$/.test(url.pathname)) {
        const identity = parseBaskuleIdentity(request.headers.get(BASKULE_IDENTITY_HEADER));
        if (!identity) return Response.json({ error: "unauthorized" }, { status: 401 });
        if (!config.computerdUrl || !config.computerdToken)
          return Response.json({ error: "computer unavailable" }, { status: 503 });
        const route = url.pathname.split("/").at(-1)!;
        if (
          route === "ws"
            ? !upgrade || request.method !== "GET"
            : request.method !== (route === "upload" ? "POST" : "GET")
        )
          return new Response(null, { status: 405 });
        const upstream = await fetch(
          browserEndpoint(
            { url: config.computerdUrl, token: config.computerdToken, spaceId: config.spaceId },
            route,
          ) + url.search,
          {
            method: request.method,
            headers: {
              authorization: `Bearer ${config.computerdToken}`,
              ...(upgrade ? { upgrade: "websocket" } : {}),
              ...(request.headers.has("content-type")
                ? { "content-type": request.headers.get("content-type")! }
                : {}),
            },
            ...(request.method === "POST" ? { body: request.body } : {}),
          },
        );
        if (!upgrade || upstream.status !== 101) return upstream;
        const remote = (upstream as Response & { webSocket: BrowserSocket }).webSocket;
        const pair = new WebSocketPair();
        const local = pair[1];
        remote.accept();
        local.accept();
        const releaseHost = config.onSocketOpen?.() ?? (() => {});
        const entry: SpaceSocket = {
          userId: identity.userId,
          sessionId: identity.sessionId,
          close: (code, reason) => {
            local.close(code, reason);
            remote.close(code, reason);
          },
        };
        sockets.add(entry);
        let closed = false;
        const done = (event?: { readonly code: number; readonly reason: string }) => {
          if (closed) return;
          closed = true;
          sockets.delete(entry);
          releaseHost();
          try {
            const code = event && ![1005, 1006, 1015].includes(event.code) ? event.code : 1000;
            local.close(code, event?.reason);
            remote.close(code, event?.reason);
          } catch {}
        };
        for (const [from, to] of [
          [local, remote],
          [remote, local],
        ] as const) {
          from.addEventListener("message", (event) => {
            try {
              to.send(event.data);
            } catch {
              done();
            }
          });
          from.addEventListener("close", done);
          from.addEventListener("error", () => done());
        }
        return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
      }
      const decision = classifyRoute(request.method, url.pathname, upgrade);
      if (!decision.allow) {
        return Response.json(
          { error: "unsupported_in_baskule", message: decision.reason },
          { status: decision.status },
        );
      }
      if (!upgrade) {
        const response = await captured.handler(request);
        if (!response.headers.has("content-encoding")) return response;
        // Effect already encoded the body. Workerd would otherwise compress it again.
        const init: ResponseInit & { encodeBody: "manual" } = {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
          encodeBody: "manual",
        };
        return new Response(response.body, init);
      }
      const identity = parseBaskuleIdentity(request.headers.get(BASKULE_IDENTITY_HEADER));
      return handleUpgrade(captured, request, {
        scope,
        waitUntil: config.waitUntil,
        onOpen: (closeSocket) => {
          const releaseHost = config.onSocketOpen?.() ?? (() => {});
          const entry: SpaceSocket = {
            userId: identity?.userId ?? "",
            sessionId: identity?.sessionId ?? "",
            close: (code, reason) => {
              closeSocket(code, reason);
            },
          };
          sockets.add(entry);
          return () => {
            sockets.delete(entry);
            releaseHost();
          };
        },
      });
    },
    sockets: () => Array.from(sockets),
    revoke: async (target) => {
      const revoked = await run(
        Effect.flatMap(Effect.service(SessionStore.SessionStore), (sessions) =>
          revokeFrontSessions(sessions, target),
        ),
      );
      let closed = 0;
      for (const socket of sockets) {
        if (
          (target.userId && socket.userId === target.userId) ||
          (target.sessionId && socket.sessionId === target.sessionId)
        ) {
          socket.close(REVOKED_CLOSE_CODE, "revoked");
          closed++;
        }
      }
      return { revoked, closed };
    },
    isPushCurrent: async (eventId, threadId) => {
      const candidate = await run(
        Effect.flatMap(ProjectionStore.ProjectionStoreV2, (store) =>
          currentPushNotification(ThreadId.make(threadId), store),
        ),
      );
      return candidate?.eventId === eventId;
    },
    drainPushEffects: async () => {
      await run(Effect.flatMap(OrchestrationEffectWorkerV2, (worker) => worker.drain(64)));
    },
    activeRuns: () =>
      Number(
        sql(
          `SELECT count(*) FROM orchestration_v2_projection_runs WHERE status IN (${activeStatuses})`,
        )[0]?.[0] ?? 0,
      ),
    nextWakeAt: () => {
      const [task] = sql(
        "SELECT min(next_run_at) FROM scheduled_tasks WHERE enabled = 1 AND next_run_at IS NOT NULL",
      );
      const [snooze] = sql(
        "SELECT min(json_extract(payload_json, '$.snoozedUntil')) FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL AND json_extract(payload_json, '$.snoozedUntil') > ?",
        new Date().toISOString(),
      );
      const [push] = sql(
        "SELECT min(CASE WHEN status='running' THEN lease_expires_at ELSE available_at END) FROM orchestration_v2_effect_outbox WHERE effect_type='baskule.push' AND status IN ('pending','running')",
      );
      const times = [task?.[0], snooze?.[0], push?.[0]]
        .filter((v): v is string => typeof v === "string")
        .map((v) => Date.parse(v))
        .filter((v) => Number.isFinite(v));
      return times.length === 0 ? null : Math.min(...times);
    },
    stopActiveRuns: async (reason) => {
      const threads = sql(
        `SELECT DISTINCT thread_id FROM orchestration_v2_projection_runs WHERE status IN (${activeStatuses})`,
      ).map((r) => String(r[0]));
      for (const threadId of threads) {
        await run(
          ThreadMessageIntake.dispatchCommand(
            {
              type: "thread.stop",
              commandId: CommandId.make(`baskule-stop:${threadId}:${Date.now()}`),
              threadId: ThreadId.make(threadId),
              reason,
            },
            { managesProviders: false },
          ).pipe(Effect.ignore),
        );
      }
      return threads.length;
    },
    wakePiJob: async (job) => {
      const [thread] = sql(
        "SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id=? AND deleted_at IS NULL AND archived_at IS NULL",
        job.chatId,
      );
      if (!thread) return;
      const id = BASKULE_PI_JOB_MESSAGE_PREFIX + job.id;
      const outcome = job.exit === 0 ? "completed" : "failed";
      await run(
        ThreadMessageIntake.dispatchCommand(
          {
            type: "message.dispatch",
            commandId: CommandId.make(id),
            messageId: MessageId.make(id),
            threadId: ThreadId.make(job.chatId),
            text: `Background job ${job.id} exited with code ${job.exit}. Read its output with job_output.`,
            notification: {
              source: { kind: "command" },
              outcome,
              summary: `Background command ${outcome}`,
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            author: job.author,
          },
          { managesProviders: false },
        ),
      );
    },
    wakeDueSnoozes: async () => {
      const due = sql(
        "SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL AND json_extract(payload_json, '$.snoozedUntil') IS NOT NULL AND json_extract(payload_json, '$.snoozedUntil') <= ?",
        new Date().toISOString(),
      ).map((r) => String(r[0]));
      for (const threadId of due) {
        const at = Date.now();
        for (const command of [
          // Mark unread first: a crash between commands leaves the snooze due, so the next alarm retries it.
          { type: "thread.mark-unread" as const },
          { type: "thread.unsnooze" as const, reason: "user" as const },
        ]) {
          await run(
            ThreadMessageIntake.dispatchCommand(
              {
                ...command,
                commandId: CommandId.make(`baskule-snooze-wake:${command.type}:${threadId}:${at}`),
                threadId: ThreadId.make(threadId),
              },
              { managesProviders: false },
            ).pipe(Effect.ignore),
          );
        }
      }
      return due.length;
    },
    dispose: async () => {
      try {
        for (const socket of sockets) {
          try {
            socket.close(1001, "space restarting");
          } catch {}
        }
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void), {
          scheduler: new Scheduler.MixedScheduler("sync"),
        });
      }
    },
  };
  return server;
};
