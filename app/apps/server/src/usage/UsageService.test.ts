// oxlint-disable effecttsgo/node-builtin-import -- the suite seeds and grows real
// transcript trees on disk, outside the service's Effect FileSystem.
import * as FileSystem from "effect/FileSystem";
import * as Clock from "effect/Clock";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  UsageDay,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ProviderHostLive from "../provider/ProviderHostLive.ts";
import * as UsageService from "./UsageService.ts";
import { SCAN_CACHE_FILE_NAME } from "./usageScanCache.ts";

const encodeUnknownJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const decodeUnknownJsonString = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));

const COPY_RATES = {
  "claude-fable-5": {
    input_cost_per_token: 1e-5,
    output_cost_per_token: 5e-5,
    cache_read_input_token_cost: 1e-6,
    cache_creation_input_token_cost: 1.25e-5,
  },
};

const WINDOW: UsageSummaryInput = {
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-07-31"),
  untilDay: UsageDay.make("2026-08-02"),
};

const setup = Effect.gen(function* () {
  const home = yield* Effect.promise(() =>
    NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-service-test-")),
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
  );
  const transcriptDir = NodePath.join(home, ".pi", "agent", "sessions", "proj");
  yield* Effect.promise(() => NodeFSP.mkdir(transcriptDir, { recursive: true }));
  return {
    home,
    transcript: NodePath.join(transcriptDir, "session.jsonl"),
    settings: {
      providerInstances: {
        [ProviderInstanceId.make("pi")]: { driver: ProviderDriverKind.make("pi") },
      },
    },
  };
});

const piSession = (id = "test-session") => encodeUnknownJsonString({ type: "session", id }) + "\n";

function piLine(id: number, output: number, model = "claude-fable-5") {
  return (
    encodeUnknownJsonString({
      type: "message",
      id: `msg-${id}`,
      timestamp: "2026-08-01T10:00:00Z",
      message: { role: "assistant", provider: "anthropic", model, usage: { input: 10, output } },
    }) + "\n"
  );
}

function totalOutputTokens(summary: { buckets: readonly { totals: { outputTokens: number } }[] }) {
  return summary.buckets.reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0);
}

// Usage reads only enabled instances the user allowed.
const grantUsageAccess = (
  settings: Parameters<typeof ServerSettings.layerTest>[0],
): Parameters<typeof ServerSettings.layerTest>[0] =>
  settings?.providerInstances === undefined
    ? settings
    : {
        ...settings,
        providerInstances: Object.fromEntries(
          Object.entries(settings.providerInstances).map(([id, instance]) => [
            id,
            { enabled: true, usageAccess: "allowed", ...instance },
          ]),
        ),
      };

const layerService = (input: {
  readonly prefix: string;
  readonly home: string;
  readonly settings: Parameters<typeof ServerSettings.layerTest>[0];
  readonly onRatesFetch?: (request: HttpClientRequest.HttpClientRequest) => void;
  readonly ratesDocument?: unknown;
  readonly ratesStatus?: () => number;
  readonly ratesResponse?: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<Response, HttpClientError.HttpClientError>;
  readonly environment?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly hostname?: string;
  readonly secretStore?: Partial<ServerSecretStore.ServerSecretStore["Service"]>;
}) =>
  Layer.empty.pipe(
    Layer.provideMerge(Layer.empty),
    Layer.provideMerge(ProviderHostLive.layer),
    Layer.provideMerge(Layer.empty),
    Layer.provideMerge(Layer.mock(BackgroundPolicy.BackgroundPolicy)({})),
    Layer.provideMerge(
      Layer.mock(ServerSecretStore.ServerSecretStore)({
        get: () => Effect.succeedNone,
        ...input.secretStore,
      }),
    ),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), NodePath.join(input.home, input.prefix)),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.succeed(HostProcess.Platform, input.platform ?? "linux")),
    Layer.provideMerge(Layer.succeed(HostProcess.Hostname, input.hostname ?? "usage-test-host")),
    Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, input.home)),
    Layer.provideMerge(ServerSettings.layerTest(grantUsageAccess(input.settings))),
    Layer.provideMerge(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.suspend(() => {
            input.onRatesFetch?.(request);
            const response = input.ratesResponse
              ? input.ratesResponse(request)
              : Effect.succeed(
                  Response.json(input.ratesDocument ?? {}, {
                    status: input.ratesStatus?.() ?? 200,
                  }),
                );
            return response.pipe(
              Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
            );
          }),
        ),
      ),
    ),
    Layer.provideMerge(
      Layer.succeed(HostProcess.Environment, {
        HOME: input.home,

        XDG_CONFIG_HOME: NodePath.join(input.home, "config"),
        APPDATA: NodePath.join(input.home, "config"),
        ...input.environment,
      }),
    ),
  );

/**
 * Each waiting gate holds one libuv pool thread; keep at most three.
 */

describe("UsageService", () => {
  it.live("includes host and configured Pi session histories once across directory aliases", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const hostRoot = NodePath.join(home, ".pi", "agent", "sessions");
      const instanceRoot = NodePath.join(home, "pi-work");
      const alias = NodePath.join(home, "pi-alias");
      const agentDir = NodePath.join(home, "pi-other");
      const histories = [
        { root: hostRoot, id: "host", output: 5 },
        { root: instanceRoot, id: "work", output: 7 },
        { root: NodePath.join(agentDir, "sessions"), id: "other", output: 11 },
      ];
      yield* Effect.promise(async () => {
        for (const { root, id, output } of histories) {
          await NodeFSP.mkdir(root, { recursive: true });
          const entries = [
            { type: "session", id: `session-${id}` },
            {
              type: "message",
              id,
              timestamp: "2026-08-01T10:00:00Z",
              message: {
                role: "assistant",
                provider: "example",
                model: "example-model",
                usage: { input: 10, output },
              },
            },
          ];
          await NodeFSP.writeFile(
            NodePath.join(root, "session.jsonl"),
            `${entries.map((entry) => encodeUnknownJsonString(entry)).join("\n")}\n`,
          );
        }
        await NodeFSP.symlink(instanceRoot, alias, "junction");
      });
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-pi-instances",
            home,
            settings: {
              ...settings,
              providerInstances: {
                ...settings.providerInstances,
                [ProviderInstanceId.make("pi-work")]: {
                  driver: ProviderDriverKind.make("pi"),
                  config: { launchArgs: `--session-dir "${instanceRoot}"` },
                  environment: [
                    {
                      name: "PI_CODING_AGENT_SESSION_DIR",
                      value: alias,
                      sensitive: false,
                    },
                  ],
                },
                [ProviderInstanceId.make("pi-other")]: {
                  driver: ProviderDriverKind.make("pi"),
                  environment: [{ name: "PI_CODING_AGENT_DIR", value: agentDir, sensitive: false }],
                },
              },
            },
          }),
        ),
      );
      const summary = yield* service.readSummary(WINDOW);
      const sources = summary.sources.filter((source) => source.fingerprint.provider === "pi");
      const expectedRoots = yield* Effect.forEach(histories, ({ root }) =>
        Effect.promise(() => NodeFSP.realpath(root)),
      );
      assert.deepStrictEqual(
        sources.map((source) => source.fingerprint.resolvedHomePath).sort(),
        expectedRoots.sort(),
      );
      assert.deepStrictEqual(
        summary.buckets
          .filter((bucket) => bucket.provider === "pi")
          .map((bucket) => bucket.totals.outputTokens)
          .sort((a, b) => a - b),
        [5, 7, 11],
      );
    }),
  );

  it.live("tries the GitHub API after the primary pricing request times out", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const primaryStarted = yield* Deferred.make<void>();
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-rates-timeout-test",
            home,
            settings,
            ratesResponse: (request) =>
              request.url.startsWith("https://api.github.com/")
                ? Effect.succeed(
                    Response.json({
                      "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
                    }),
                  )
                : Deferred.succeed(primaryStarted, undefined).pipe(Effect.andThen(Effect.never)),
          }),
        ),
      );
      const refresh = yield* service.refreshRates.pipe(Effect.forkChild);
      yield* Deferred.await(primaryStarted);
      yield* TestClock.adjust(Duration.seconds(10));
      const pricing = yield* Fiber.join(refresh);
      assert.strictEqual(pricing.status, "fresh");
      assert.strictEqual(pricing.knownModels, 1);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.live("keeps pricing unavailable when neither download has usable rates", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const service = yield* UsageService.make.pipe(
        Effect.provide(layerService({ prefix: "usage-service-rates-empty-test", home, settings })),
      );
      const pricing = yield* service.refreshRates;
      assert.strictEqual(pricing.status, "unavailable");
      assert.isNull(pricing.fetchedAt);
    }).pipe(Effect.scoped),
  );

  it.live.each([false, true])(
    "throttles failed pricing loads from completion with cached rates: %s",
    (hasCachedRates) =>
      Effect.gen(function* () {
        const { settings, home } = yield* setup;
        const primaryStarted = yield* Deferred.make<void>();
        const fallbackStarted = yield* Deferred.make<void>();
        let responding = true;
        let requests = 0;
        const service = yield* UsageService.make.pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-rates-retry-floor-test",
              home,
              settings,
              onRatesFetch: () => {
                requests += 1;
              },
              ratesResponse: (request) =>
                responding
                  ? Effect.succeed(
                      Response.json({
                        "claude-fable-5": {
                          input_cost_per_token: 1e-5,
                          output_cost_per_token: 5e-5,
                        },
                      }),
                    )
                  : Deferred.succeed(
                      request.url.startsWith("https://api.github.com/")
                        ? fallbackStarted
                        : primaryStarted,
                      undefined,
                    ).pipe(Effect.andThen(Effect.never)),
            }),
          ),
        );
        let fetchedAt: string | null = null;
        if (hasCachedRates) {
          fetchedAt = (yield* service.refreshRates).fetchedAt;
          yield* TestClock.adjust(Duration.hours(24));
        }
        responding = false;
        const refresh = yield* service.refreshRates.pipe(Effect.forkChild);
        yield* Deferred.await(primaryStarted);
        yield* TestClock.adjust(Duration.seconds(10));
        yield* Deferred.await(fallbackStarted);
        yield* TestClock.adjust(Duration.seconds(10));
        const failed = yield* Fiber.join(refresh);
        const expectedStatus = hasCachedRates ? "cached" : "unavailable";
        assert.strictEqual(failed.status, expectedStatus);
        assert.strictEqual(failed.fetchedAt, fetchedAt);
        const requestsAfterFailure = requests;
        assert.strictEqual(requestsAfterFailure, hasCachedRates ? 3 : 2);

        responding = true;
        const [immediate, summary] = yield* Effect.all(
          [service.refreshRates, service.readSummary(WINDOW)],
          { concurrency: 2 },
        );
        assert.strictEqual(immediate.status, expectedStatus);
        assert.strictEqual(summary.pricing.status, expectedStatus);
        assert.strictEqual(requests, requestsAfterFailure);
        yield* TestClock.adjust(Duration.seconds(59));
        const coolingDown = yield* service.refreshRates;
        assert.strictEqual(coolingDown.status, expectedStatus);
        assert.strictEqual(coolingDown.fetchedAt, fetchedAt);
        assert.strictEqual(requests, requestsAfterFailure);

        yield* TestClock.adjust(Duration.seconds(1));
        const recovered = yield* service.refreshRates;
        assert.strictEqual(recovered.status, "fresh");
        assert.strictEqual(recovered.knownModels, 1);
        assert.notStrictEqual(recovered.fetchedAt, fetchedAt);
        assert.strictEqual(requests, requestsAfterFailure + 1);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("does not orphan an in-flight scan when its first caller is interrupted", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const service = yield* UsageService.make.pipe(
        Effect.provide(layerService({ prefix: "usage-service-interruption-test", home, settings })),
      );

      let orphanedAt: number | undefined;
      // oxlint-disable-next-line t3code/no-polling-loop-in-tests -- Fixed-count scheduler interruption matrix; each iteration exercises a different interruption point.
      for (let interruptAt = 1; interruptAt <= 31; interruptAt += 1) {
        const tasks: Array<() => void> = [];
        const dispatcher: Scheduler.SchedulerDispatcher = {
          scheduleTask: (task) => tasks.push(task),
          flush: () => {
            let task: (() => void) | undefined;
            while ((task = tasks.shift()) !== undefined) task();
          },
        };

        let requestFiber: Fiber.Fiber<unknown, unknown> | undefined;
        let requestChecks = 0;
        const scheduler: Scheduler.Scheduler = {
          executionMode: "async",
          makeDispatcher: () => dispatcher,
          shouldYield: (fiber) => {
            if (fiber !== requestFiber) return false;
            requestChecks += 1;
            if (requestChecks !== interruptAt) return false;
            fiber.interruptUnsafe();
            return true;
          },
        };

        const input: UsageSummaryInput = {
          ...WINDOW,
          sinceDay: UsageDay.make("2026-09-01"),
          untilDay: UsageDay.make(`2026-08-${String(interruptAt).padStart(2, "0")}`),
        };
        const first = yield* service
          .readSummary(input)
          .pipe(
            Effect.exit,
            Effect.provideService(Scheduler.Scheduler, scheduler),
            Effect.forkChild,
          );
        requestFiber = first;
        yield* Effect.yieldNow;
        dispatcher.flush();

        const second = yield* service.readSummary(input).pipe(
          Effect.match({
            onFailure: (error) => error.reason,
            onSuccess: () => "success" as const,
          }),
          Effect.provideService(Scheduler.Scheduler, scheduler),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        dispatcher.flush();
        const secondExit = second.pollUnsafe();
        if (secondExit === undefined) {
          second.interruptUnsafe();
          orphanedAt = interruptAt;
          break;
        }
        if (Exit.isFailure(secondExit)) {
          assert.fail("the matching request fiber was interrupted");
        }
        assert.strictEqual(secondExit.value, "invalidWindow");
      }

      assert.isUndefined(
        orphanedAt,
        `interruption left the next matching request pending at scheduler check ${orphanedAt}`,
      );
    }),
  );

  it.effect(
    "parses each cold transcript once across overlapping windows and keeps the settled summary cached",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const paths = Array.from({ length: 12 }, (_, i) =>
          NodePath.join(NodePath.dirname(transcript), `session-${i}.jsonl`),
        );
        yield* Effect.forEach(paths, (file, i) =>
          Effect.promise(() =>
            NodeFSP.writeFile(file, piSession(`session-${i % 5}`) + piLine(i, i + 1)),
          ),
        );
        const windows = ["2026-07-01", "2026-07-20", "2026-07-31"].map(
          (sinceDay): UsageSummaryInput => ({ ...WINDOW, sinceDay: UsageDay.make(sinceDay) }),
        );
        const serviceLayer = (prefix: string) =>
          layerService({ prefix, home, settings, ratesDocument: COPY_RATES });
        const sequential = yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          return yield* Effect.forEach(windows, (input) => service.readSummary(input));
        }).pipe(Effect.provide(serviceLayer("overlap-sequential")));

        const parsedFiles: unknown[] = [];
        let dirScans = 0;
        const parseTracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              if (options.name === "UsageService.scanTranscriptDir") {
                dirScans += 1;
                const parsed = span.attributes.get("usage.files_parsed");
                if (parsed !== undefined) parsedFiles.push(parsed);
              }
            };
            return span;
          },
        });
        const { overlapping, followUpDirScans } = yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const overlapping = yield* Effect.forEach(
            windows,
            (input) => service.readSummary(input),
            {
              concurrency: "unbounded",
            },
          );
          // Every overlapping window reused the settled cold cache entries, so a follow-up maxStaleMs read hits summaryCache.
          const scansBefore = dirScans;
          const cached = yield* Effect.forEach(windows, (input) =>
            service.readSummary({ ...input, maxStaleMs: 60_000 }),
          );
          for (const [index, summary] of cached.entries()) {
            assert.strictEqual(summary.revision, overlapping[index]!.revision);
          }
          return { overlapping, followUpDirScans: dirScans - scansBefore };
        }).pipe(Effect.withTracer(parseTracer), Effect.provide(serviceLayer("overlap-concurrent")));

        // Each window scans the same 12 cold transcripts; only one scan parses each.
        assert.strictEqual(
          parsedFiles.reduce((sum: number, count) => sum + Number(count), 0),
          paths.length,
        );
        assert.strictEqual(followUpDirScans, 0);
        for (const [index, summary] of overlapping.entries()) {
          assert.strictEqual(totalOutputTokens(summary), 78);
          assert.deepStrictEqual(summary.buckets, sequential[index]!.buckets);
          assert.deepStrictEqual(summary.sources, sequential[index]!.sources);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("persists only changed transcripts and restores their usage after deletion", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const paths = Array.from({ length: 16 }, (_, i) =>
        NodePath.join(NodePath.dirname(transcript), `session-${i}.jsonl`),
      );
      yield* Effect.forEach(paths, (file, i) =>
        Effect.promise(() => NodeFSP.writeFile(file, piSession(`session-${i}`) + piLine(i, 1))),
      );
      yield* Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
        const service = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 16);
        yield* service.awaitPersisted;
        const base = yield* Effect.promise(() => NodeFSP.stat(cachePath));
        for (const i of [0, 1]) {
          yield* Effect.promise(() => NodeFSP.appendFile(paths[i]!, piLine(20 + i, 2)));
          const current = i === 0 ? service : yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* current.readSummary(WINDOW)), 18 + i * 2);
          yield* current.awaitPersisted;
          const saved = yield* Effect.promise(() => NodeFSP.stat(cachePath));
          assert.strictEqual(saved.ino, base.ino);
          assert.strictEqual(saved.size, base.size);
          const changes = yield* Effect.promise(() => NodeFSP.stat(`${cachePath}.changes`));
          assert.isBelow(changes.size, base.size);
        }
        yield* Effect.forEach(paths, (file) => Effect.promise(() => NodeFSP.rm(file)));
        const restored = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* restored.readSummary(WINDOW)), 20);
        yield* restored.awaitPersisted;
      }).pipe(
        Effect.scoped,
        Effect.provide(layerService({ prefix: "usage-incremental", home, settings })),
      );
    }),
  );

  it.effect.each(["readable", "malformed", "unreadable"] as const)(
    "upgrades a v20 cache with the usage saved in its %s changes file",
    (changesFile) =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const paths = Array.from({ length: 16 }, (_, i) =>
          NodePath.join(NodePath.dirname(transcript), `session-${i}.jsonl`),
        );
        yield* Effect.forEach(paths, (file, i) =>
          Effect.promise(() => NodeFSP.writeFile(file, piSession(`session-${i}`) + piLine(i, 1))),
        );
        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
          const legacyPath = NodePath.join(stateDir, "usage-scan-cache-v20.json");
          const cacheFiles = Effect.promise(async () =>
            (await NodeFSP.readdir(stateDir))
              .filter((name) => name.startsWith("usage-scan-cache-v20"))
              .toSorted(),
          );
          const service = yield* UsageService.make;
          yield* service.readSummary(WINDOW);
          yield* service.awaitPersisted;
          yield* Effect.promise(() => NodeFSP.appendFile(paths[0]!, piLine(20, 2)));
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 18);
          yield* service.awaitPersisted;

          let legacyChanges = "";
          yield* Effect.promise(async () => {
            for (const suffix of ["", ".changes"]) {
              const document = decodeUnknownJsonString(
                await NodeFSP.readFile(`${cachePath}${suffix}`, "utf8"),
              ) as object;
              legacyChanges = encodeUnknownJsonString({ ...document, version: 20 });
              await NodeFSP.writeFile(`${legacyPath}${suffix}`, legacyChanges);
              await NodeFSP.rm(`${cachePath}${suffix}`);
            }
            for (const file of paths) await NodeFSP.rm(file);
            if (changesFile === "readable") return;
            await NodeFSP.rm(`${legacyPath}.changes`);
            if (changesFile === "malformed") await NodeFSP.writeFile(`${legacyPath}.changes`, "{");
            else await NodeFSP.mkdir(`${legacyPath}.changes`);
          });

          if (changesFile !== "readable") {
            const upgraded = yield* UsageService.make;
            assert.strictEqual(totalOutputTokens(yield* upgraded.readSummary(WINDOW)), 16);
            yield* upgraded.awaitPersisted;
            yield* Effect.promise(() => NodeFSP.stat(cachePath));
            assert.deepStrictEqual(yield* cacheFiles, [
              "usage-scan-cache-v20.json",
              "usage-scan-cache-v20.json.changes",
            ]);
            yield* Effect.promise(async () => {
              await NodeFSP.rm(`${legacyPath}.changes`, { recursive: true });
              await NodeFSP.writeFile(`${legacyPath}.changes`, legacyChanges);
            });
          }

          const merged = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* merged.readSummary(WINDOW)), 18);
          yield* merged.awaitPersisted;
          assert.deepStrictEqual(yield* cacheFiles, []);
          const restarted = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(WINDOW)), 18);
        }).pipe(
          Effect.scoped,
          Effect.provide(layerService({ prefix: "usage-v20-changes-upgrade", home, settings })),
        );
      }),
  );

  it.effect("keeps usage that only an older server's v20 snapshot holds", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const deleted = NodePath.join(NodePath.dirname(transcript), "deleted.jsonl");
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(transcript, piSession() + piLine(1, 10));
        await NodeFSP.writeFile(deleted, piSession("deleted") + piLine(2, 5));
      });
      yield* Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
        const legacyPath = NodePath.join(stateDir, "usage-scan-cache-v20.json");
        const older = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* older.readSummary(WINDOW)), 15);
        yield* older.awaitPersisted;
        const legacySnapshot = yield* Effect.promise(async () => {
          const document = decodeUnknownJsonString(
            await NodeFSP.readFile(cachePath, "utf8"),
          ) as object;
          await NodeFSP.rm(cachePath);
          await NodeFSP.rm(deleted);
          return encodeUnknownJsonString({ ...document, version: 20 });
        });

        const current = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* current.readSummary(WINDOW)), 10);
        yield* current.awaitPersisted;
        yield* Effect.promise(() => NodeFSP.writeFile(legacyPath, legacySnapshot));

        const merged = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* merged.readSummary(WINDOW)), 15);
        yield* merged.awaitPersisted;
        assert.notInclude(
          yield* Effect.promise(() => NodeFSP.readdir(stateDir)),
          "usage-scan-cache-v20.json",
        );
        const restarted = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(WINDOW)), 15);
      }).pipe(
        Effect.scoped,
        Effect.provide(layerService({ prefix: "usage-v20-snapshot-merge", home, settings })),
      );
    }),
  );

  it.effect(
    "reuses fresh superset scans and cached summaries under maxStaleMs while bypassing them on explicit refresh",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T15:00:00Z"));
        const { transcript, settings, home } = yield* setup;
        const earlier = NodePath.join(NodePath.dirname(transcript), "earlier.jsonl");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(earlier, piSession("earlier") + piLine(1, 5));
          await NodeFSP.writeFile(
            transcript,
            piSession() + piLine(2, 7).replace("2026-08-01T10:00:00Z", "2026-08-02T12:00:00Z"),
          );
        });
        const service = yield* UsageService.make.pipe(
          Effect.provide(layerService({ prefix: "usage-service-max-stale", home, settings })),
        );

        const wide = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(wide), 12);

        // Append new usage on disk; a maxStaleMs read reuses the fresh scan without walking disk.
        yield* Effect.promise(() =>
          NodeFSP.appendFile(
            transcript,
            piLine(3, 9).replace("2026-08-01T10:00:00Z", "2026-08-02T13:00:00Z"),
          ),
        );
        yield* TestClock.adjust("10 seconds");
        const cachedWide = yield* service.readSummary({ ...WINDOW, maxStaleMs: 60_000 });
        assert.strictEqual(totalOutputTokens(cachedWide), 12);
        // A reused answer keeps its scan time, so a newer scan of the same directory still wins a merge.
        assert.strictEqual(cachedWide.readAt, wide.readAt);

        // Narrower window reuses the fresh wide scan's cached files and pre-aggregated rollups.
        const narrow = yield* service.readSummary({
          ...WINDOW,
          sinceDay: UsageDay.make("2026-08-02"),
          untilDay: UsageDay.make("2026-08-02"),
          maxStaleMs: 60_000,
        });
        assert.strictEqual(totalOutputTokens(narrow), 7);
        assert.strictEqual(Date.parse(narrow.readAt), Date.parse(wide.readAt));

        // Explicit refresh (no maxStaleMs) scans disk immediately and sees the new record.
        const refreshed = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(refreshed), 21);

        // Once maxStaleMs expires, stale reuse stops and a fresh scan runs again.
        yield* Effect.promise(() =>
          NodeFSP.appendFile(
            transcript,
            piLine(4, 4).replace("2026-08-01T10:00:00Z", "2026-08-02T14:00:00Z"),
          ),
        );
        yield* TestClock.adjust("65 seconds");
        const expired = yield* service.readSummary({ ...WINDOW, maxStaleMs: 60_000 });
        assert.strictEqual(totalOutputTokens(expired), 25);
      }),
  );

  it.effect("keeps daily rollups when a rates refresh returns the same prices", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-08-02T00:00:00Z"));
      const { transcript, settings, home } = yield* setup;
      const prefix = "usage-service-identical-rates";
      yield* Effect.promise(() =>
        NodeFSP.writeFile(transcript, piSession() + piLine(1, 5) + piLine(2, 7)),
      );
      const fable = { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 };
      const other = { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 };
      // Same prices in a different key order, then a real price change.
      const documents = [
        { "claude-fable-5": fable, "other-model": other },
        { "other-model": other, "claude-fable-5": fable },
        { "claude-fable-5": { ...fable, output_cost_per_token: 1e-4 }, "other-model": other },
      ];
      let fetchCount = 0;
      const scans: Tracer.NativeSpan[] = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          if (options.name === "UsageService.scanSummary") scans.push(span);
          return span;
        },
      });
      const { service, stateDir } = yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const service = yield* UsageService.make;
        return { service, stateDir: config.stateDir };
      }).pipe(
        Effect.provide(
          layerService({
            prefix,
            home,
            settings,
            ratesResponse: () => Effect.succeed(Response.json(documents[fetchCount++])),
          }),
        ),
      );
      const read = Effect.gen(function* () {
        const summary = yield* service.readSummary(WINDOW).pipe(Effect.withTracer(tracer));
        return { summary, rollupsBuilt: scans.at(-1)?.attributes.get("usage.rollups_built") };
      });
      const totalCost = (summary: UsageSummary) =>
        summary.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0);
      const refresh = Effect.gen(function* () {
        yield* TestClock.adjust("61 seconds");
        return yield* service.refreshRates;
      });
      const readSavedRates = Effect.promise(async () =>
        JSON.parse(
          await NodeFSP.readFile(NodePath.join(stateDir, "usage-model-rates.json"), "utf8"),
        ),
      );

      assert.strictEqual((yield* read).rollupsBuilt, 1);
      const { summary: warm, rollupsBuilt: warmBuilt } = yield* read;
      assert.strictEqual(warmBuilt, 0);

      const identicalPricing = yield* refresh;
      assert.strictEqual(fetchCount, 2);
      const { summary: identical, rollupsBuilt: identicalBuilt } = yield* read;
      assert.strictEqual(identicalBuilt, 0);
      assert.deepStrictEqual(identical.buckets, warm.buckets);
      assert.strictEqual(identical.revision, warm.revision);
      assert.deepStrictEqual(identical.pricing, identicalPricing);
      assert.isAbove(Date.parse(identical.pricing.fetchedAt!), Date.parse(warm.pricing.fetchedAt!));
      const savedIdentical = yield* readSavedRates;
      assert.strictEqual(savedIdentical.fetchedAtMs, Date.parse(identicalPricing.fetchedAt!));
      assert.deepStrictEqual(savedIdentical.document, documents[1]);

      yield* refresh;
      const { summary: changed, rollupsBuilt: changedBuilt } = yield* read;
      assert.strictEqual(changedBuilt, 1);
      assert.closeTo(totalCost(warm), 20 * 1e-5 + 12 * 5e-5, 1e-12);
      assert.closeTo(totalCost(changed), 20 * 1e-5 + 12 * 1e-4, 1e-12);
      assert.notStrictEqual(changed.revision, warm.revision);
    }),
  );

  it.effect(
    "refreshes stale cached LiteLLM rates in the background without blocking readSummary",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T00:00:00Z"));
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() =>
          NodeFSP.writeFile(transcript, piSession() + piLine(1, 5, "claude-fable-5")),
        );
        const releaseFetch = yield* Deferred.make<void>();
        const fetchStarted = yield* Deferred.make<void>();
        let fetchCount = 0;
        const serviceLayer = layerService({
          prefix: "usage-service-bg-rates",
          home,
          settings,
          ratesResponse: () => {
            fetchCount += 1;
            if (fetchCount === 1) {
              return Effect.succeed(
                Response.json({
                  "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
                }),
              );
            }
            return Deferred.succeed(fetchStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFetch)),
              Effect.as(
                Response.json({
                  "claude-fable-5": { input_cost_per_token: 2e-5, output_cost_per_token: 1e-4 },
                }),
              ),
            );
          },
        });

        const first = yield* UsageService.make.pipe(Effect.provide(serviceLayer));
        const initial = yield* first.readSummary(WINDOW);
        assert.strictEqual(initial.pricing.status, "fresh");
        assert.closeTo(initial.buckets[0]?.costUsd ?? -1, 0.00035, 1e-12);

        // Advance past the 24h TTL: the next scan answers immediately with cached rates while
        // the slow network refresh completes in the background.
        yield* TestClock.adjust(Duration.hours(25));
        const stale = yield* first.readSummary(WINDOW);
        assert.strictEqual(stale.pricing.status, "cached");
        assert.closeTo(stale.buckets[0]?.costUsd ?? -1, 0.00035, 1e-12);

        yield* Deferred.await(fetchStarted);
        // A concurrent read while the background fetch holds ratesLock also answers immediately
        // with cached rates instead of blocking on the slow HTTP request.
        const concurrent = yield* first.readSummary({
          ...WINDOW,
          sinceDay: UsageDay.make("2026-08-01"),
        });
        assert.strictEqual(concurrent.pricing.status, "cached");
        assert.closeTo(concurrent.buckets[0]?.costUsd ?? -1, 0.00035, 1e-12);

        yield* Deferred.succeed(releaseFetch, undefined);
        // Waiting on refreshRates synchronizes on ratesLock without triggering a third HTTP fetch.
        const refreshedPricing = yield* first.refreshRates;
        assert.strictEqual(refreshedPricing.status, "fresh");
        assert.strictEqual(fetchCount, 2);
        const after = yield* first.readSummary(WINDOW);
        assert.strictEqual(after.pricing.status, "fresh");
        assert.closeTo(after.buckets[0]?.costUsd ?? -1, 0.0007, 1e-12);
      }),
  );

  it.effect(
    "matches exact aggregation with pre-aggregated daily rollups across duplicates, aliases, overrides, filters, and malformed lines",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-09-05T12:00:00Z"));
        const { transcript, settings, home } = yield* setup;
        const dir = NodePath.dirname(transcript);
        const dupFile = NodePath.join(dir, "dup.jsonl");
        const isolatedFile = NodePath.join(dir, "isolated.jsonl");
        const malformedFile = NodePath.join(dir, "malformed.jsonl");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(transcript, piSession() + piLine(1, 5, "model-a"));
          await NodeFSP.writeFile(
            dupFile,
            piSession() + piLine(1, 8, "model-a") + piLine(2, 3, "model-b"),
          );
          await NodeFSP.writeFile(
            isolatedFile,
            piSession() + piLine(10, 11, "model-alias") + piLine(11, 4, "model-b"),
          );
          await NodeFSP.writeFile(
            malformedFile,
            piSession() + "{bad json\n" + piLine(12, 2, "model-a"),
          );
        });
        const configuredSettings = {
          ...settings,
          usageModelAliases: { "anthropic/model-alias": "model-a" },
          usagePriceOverrides: {
            "model-a": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 4 },
            "anthropic/model-a": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 4 },
            "anthropic/model-b": { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 },
          },
        };
        const service = yield* UsageService.make.pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-rollup-equivalence",
              home,
              settings: configuredSettings,
            }),
          ),
        );

        const full = yield* service.readSummary(WINDOW);
        const filtered = yield* service.readSummary({
          ...WINDOW,
          modelFilter: { exclude: [{ model: "anthropic/model-b" }] },
        });
        // Re-reading exercises the cached PreAggregatedFileRollup path on isolated files.
        const secondFull = yield* service.readSummary(WINDOW);
        assert.deepStrictEqual(secondFull.buckets, full.buckets);
        assert.deepStrictEqual(
          secondFull.sources.map((s) => [
            s.scannedFiles,
            s.skippedFiles,
            s.malformedRecords,
            s.distinctSessions,
          ]),
          full.sources.map((s) => [
            s.scannedFiles,
            s.skippedFiles,
            s.malformedRecords,
            s.distinctSessions,
          ]),
        );
        // Cross-file duplicate msg-1 merged max(5, 8) = 8; total = 8 + 3 + 11 + 4 + 2 = 28.
        assert.strictEqual(totalOutputTokens(full), 28);
        // model-a: 30 in * $2/1M + 21 out * $4/1M = 0.000144; model-b: 20 in * $1/1M + 7 out * $2/1M = 0.000034.
        assert.closeTo(
          full.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0),
          0.000178,
          1e-12,
        );
        assert.strictEqual(
          full.sources.find((source) => source.fingerprint.provider === "pi")?.distinctSessions,
          1,
        );
        // Filtered excludes model-b (3 + 4 = 7), keeping 8 + 11 + 2 = 21 and cost 0.000144.
        assert.strictEqual(totalOutputTokens(filtered), 21);
        assert.closeTo(
          filtered.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0),
          0.000144,
          1e-12,
        );
      }),
  );

  it.effect(
    "answers cold provisional reads from the persisted summary snapshot, omits secrets from its cache key, and invalidates it when rates change",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, piSession() + piLine(1, 5)));
        const secretToken = "sk-ant-super-secret-usage-test-token";
        const disabledInstanceSecret = "cur_live_secret_account_key_1";
        const mcpSecret = "mcp-header-super-secret-value";
        const piSessionDir = NodePath.join(home, "pi-custom-sessions");
        const settingsWithSecrets = {
          ...settings,
          providerInstances: {
            ...settings.providerInstances,
            [ProviderInstanceId.make("pi")]: {
              ...settings.providerInstances[ProviderInstanceId.make("pi")],
              environment: [
                { name: "ANTHROPIC_API_KEY", value: secretToken, sensitive: true },
                { name: "UNMARKED_SECRET_TOKEN", value: "unmarked-secret-token", sensitive: false },
                {
                  name: "PI_CODING_AGENT_DIR",
                  value: NodePath.join(home, ".pi", "agent"),
                  sensitive: true,
                },
              ],
            },
            [ProviderInstanceId.make("pi-work")]: {
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              config: { launchArgs: `--session-dir ${piSessionDir} --no-mcp` },
            },
            [ProviderInstanceId.make("pi-disabled")]: {
              driver: ProviderDriverKind.make("pi"),
              enabled: false,
              environment: [
                { name: "ANTHROPIC_API_KEY", value: disabledInstanceSecret, sensitive: true },
              ],
            },
          },
          mcpServers: {
            secretServer: {
              enabled: true,
              transport: {
                type: "stdio" as const,
                command: "node",
                args: [],
                env: [{ name: "MCP_SECRET_TOKEN", value: mcpSecret, sensitive: true }],
              },
            },
          },
        };
        const serviceLayer = layerService({
          prefix: "usage-service-persisted-summary",
          home,
          settings: settingsWithSecrets,
          ratesDocument: {
            "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
          },
        });

        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const initial = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(initial), 5);
          yield* service.awaitPersisted;

          const { stateDir } = yield* ServerConfig.ServerConfig;
          const summaryPath = NodePath.join(stateDir, "usage-summary-cache-v1.json");
          const fileSystem = yield* FileSystem.FileSystem;
          assert.isTrue(yield* fileSystem.exists(summaryPath));
          const persistedText = yield* fileSystem.readFileString(summaryPath);
          assert.notInclude(persistedText, secretToken);
          assert.notInclude(persistedText, "unmarked-secret-token");
          assert.notInclude(persistedText, disabledInstanceSecret);
          assert.notInclude(persistedText, mcpSecret);
          assert.notInclude(persistedText, "--no-mcp");
          assert.include(persistedText, piSessionDir);
          assert.include(persistedText, "sha256:");

          // Restart serves provisional directly from usage-summary-cache-v1.json with refreshing: true.
          yield* Effect.promise(() => NodeFSP.appendFile(transcript, piLine(2, 9)));
          const restarted = yield* UsageService.make;
          const fast = yield* restarted.readSummary({ ...WINDOW, provisional: true });
          assert.strictEqual(totalOutputTokens(fast), 5);
          assert.strictEqual(
            fast.sources.find((source) => source.fingerprint.provider === "pi")?.refreshing,
            true,
          );

          // Changing usage-model-rates.json invalidates the persisted summary snapshot.
          const ratesPath = NodePath.join(stateDir, "usage-model-rates.json");
          const fetchedAtMs = yield* Clock.currentTimeMillis;
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              ratesPath,
              JSON.stringify({
                fetchedAtMs,
                document: {
                  "claude-fable-5": { input_cost_per_token: 2e-5, output_cost_per_token: 1e-4 },
                },
              }),
            ),
          );
          const repriced = yield* UsageService.make;
          const savedRepriced = yield* repriced.readSummary({ ...WINDOW, provisional: true });
          assert.strictEqual(totalOutputTokens(savedRepriced), 5);
          assert.closeTo(savedRepriced.buckets[0]?.costUsd ?? -1, 10 * 2e-5 + 5 * 1e-4, 1e-12);
        }).pipe(Effect.scoped, Effect.provide(serviceLayer));
      }),
  );

  it.effect("keeps distinct maxStaleMs bounds separate when Pi instances share a directory", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-08-02T15:00:00Z"));
      const { transcript, settings, home } = yield* setup;
      const sharedDir = NodePath.join(home, ".pi", "agent", "sessions");
      const piTranscript = NodePath.join(NodePath.dirname(transcript), "pi-session.jsonl");
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(transcript, piSession() + piLine(1, 5));
        await NodeFSP.writeFile(piTranscript, piSession("other-session") + piLine(10, 11));
      });
      const sharedSettings = {
        ...settings,
        providerInstances: {
          ...settings.providerInstances,
          [ProviderInstanceId.make("pi-work")]: {
            driver: ProviderDriverKind.make("pi"),
            enabled: true,
            environment: [
              { name: "PI_CODING_AGENT_SESSION_DIR", value: sharedDir, sensitive: false },
            ],
          },
        },
      };
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-max-stale-shared-dir",
            home,
            settings: sharedSettings,
          }),
        ),
      );

      const initial = yield* service.readSummary(WINDOW);
      assert.strictEqual(totalOutputTokens(initial), 16);

      // Append a new record and advance 10s:
      // - maxStaleMs: 60_000 reuses the fresh scan for the wide summary (still includes both sessions)
      // - maxStaleMs: 1_000 is stricter than 10s and MUST NOT coalesce with the 60_000 scan.
      yield* Effect.promise(() => NodeFSP.appendFile(transcript, piLine(2, 9)));
      yield* TestClock.adjust("10 seconds");
      const [relaxed, strict] = yield* Effect.all(
        [
          service.readSummary({ ...WINDOW, maxStaleMs: 60_000 }),
          service.readSummary({ ...WINDOW, maxStaleMs: 1_000 }),
        ],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(totalOutputTokens(relaxed), 16);
      assert.strictEqual(totalOutputTokens(strict), 25);
      assert.strictEqual(
        strict.sources.find((source) => source.fingerprint.provider === "pi")?.distinctSessions,
        2,
      );
    }),
  );
});
