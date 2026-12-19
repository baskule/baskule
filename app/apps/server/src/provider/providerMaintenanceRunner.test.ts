import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as Context from "effect/Context";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import { describe, it, assert } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUpdateState,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as ModelManifest from "./ModelManifest.ts";
import { machineHasWork, workLease } from "./providerMaintenanceCommandCoordinator.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const NATIVE_CLI_DRIVER = ProviderDriverKind.make("nativeCli");
const PI_DRIVER = ProviderDriverKind.make("pi");
const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");
const NATIVE_CLI_INSTANCE_ID = ProviderInstanceId.make("nativeCli");
const PI_INSTANCE_ID = ProviderInstanceId.make("pi");
const encoder = new TextEncoder();

// Pin Linux so raw command/args assertions bypass Windows shim resolution.
const layerNonWindowsPlatform = Layer.succeed(HostProcess.Platform, "linux");

function lifecycleFor(provider: ProviderDriverKind): ProviderMaintenanceCapabilities {
  if (provider === NATIVE_CLI_DRIVER) {
    return makeProviderMaintenanceCapabilities({
      provider,
      packageName: null,
      updateExecutable: "native-agent",
      updateArgs: ["update"],
      updateLockKey: "native-agent",
    });
  }
  return makeProviderMaintenanceCapabilities({
    provider,
    packageName: provider === PI_DRIVER ? "@earendil-works/pi-coding-agent" : "@openai/codex",
    updateExecutable: "npm",
    updateArgs:
      provider === PI_DRIVER
        ? ["install", "-g", "@earendil-works/pi-coding-agent@latest"]
        : ["install", "-g", "@openai/codex@latest"],
    updateLockKey: "npm-global",
  });
}

const baseProvider: ServerProvider = {
  instanceId: CODEX_INSTANCE_ID,
  driver: CODEX_DRIVER,
  enabled: true,
  installed: true,
  version: "0.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const baseNativeCliProvider: ServerProvider = {
  ...baseProvider,
  instanceId: NATIVE_CLI_INSTANCE_ID,
  driver: NATIVE_CLI_DRIVER,
};

const basePiProvider: ServerProvider = {
  ...baseProvider,
  instanceId: PI_INSTANCE_ID,
  driver: PI_DRIVER,
};

const layerLatestVersionHttpClient = (version: string) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ version }, { headers: { "content-type": "application/json" } }),
        ),
      ),
    ),
  );

function mockHandle(result: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
}) {
  const exitCode =
    result.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout ?? "")),
    stderr: Stream.make(encoder.encode(result.stderr ?? "")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function layerMockSpawner(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
    options: { readonly env?: NodeJS.ProcessEnv | undefined },
  ) => {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly code?: number;
    readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
  },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
        readonly options: { readonly env?: NodeJS.ProcessEnv | undefined };
      };
      return Effect.succeed(
        mockHandle(handler(childProcess.command, childProcess.args, childProcess.options)),
      );
    }),
  );
}

function makeRegistry(
  initialProviders: ServerProvider | ReadonlyArray<ServerProvider> = baseProvider,
  options?: {
    readonly installedVersionAfterUpdate?: string;
  },
) {
  return Effect.gen(function* () {
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(
      Array.isArray(initialProviders) ? initialProviders : [initialProviders],
    );
    const updateStatesRef = yield* Ref.make<ReadonlyArray<ServerProviderUpdateState>>([]);

    const setProviderMaintenanceActionState = Effect.fn(
      "providerMaintenanceRunner.test.setProviderMaintenanceActionState",
    )(function* (input: {
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
      readonly action: "update";
      readonly state: ServerProviderUpdateState | null;
    }) {
      const targetIds = new Set(input.instanceIds);
      const updateState = input.state;
      if (updateState) {
        yield* Ref.update(updateStatesRef, (states) => [...states, updateState]);
      }
      return yield* Ref.updateAndGet(providersRef, (providers) =>
        providers.map((candidate) => {
          if (!targetIds.has(candidate.instanceId)) {
            return candidate;
          }
          if (!updateState) {
            const { updateState: _updateState, ...providerWithoutUpdateState } = candidate;
            return providerWithoutUpdateState;
          }
          return {
            ...candidate,
            updateState,
          };
        }),
      );
    });

    const registry: ProviderRegistry.ProviderRegistry["Service"] = {
      getProviders: Ref.get(providersRef),
      rebuildMissingAndRefresh: Ref.get(providersRef),
      refresh: () => Ref.get(providersRef),
      refreshInstance: () => Ref.get(providersRef),
      prepareUpdate: () => Effect.void,
      refreshAfterUpdate: () => {
        const version = options?.installedVersionAfterUpdate;
        if (version === undefined) {
          return Ref.get(providersRef);
        }
        return Ref.updateAndGet(providersRef, (providers) =>
          providers.map((provider) => ({
            ...provider,
            version,
          })),
        );
      },
      refreshWorkspaceSnapshot: () => Ref.get(providersRef),
      rescanWorkspace: () => Effect.void,
      preloadAdapter: () => Effect.void,
      runtimeModeLimits: () => Effect.succeed([]),
      invalidateModelCaches: () => Effect.void,
      refreshModelCatalog: Effect.void,
      refreshUsageLimits: () => Effect.void,
      getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
        Effect.succeed(lifecycleFor(provider)),
      setProviderMaintenanceActionState,
      streamChanges: Stream.empty,
    };

    return {
      registry,
      providersRef,
      updateStatesRef,
    };
  });
}

const makeTestRunner = (
  registry: ProviderRegistry.ProviderRegistry["Service"],
  manifest: ModelManifest.ModelManifestData | (() => ModelManifest.ModelManifestData) = {
    version: 1,
    currentModels: {},
    compatibility: [CODEX_DRIVER, PI_DRIVER].map((driver) => ({
      driver,
      t3CodeRange: ">=0.0.42",
      ranges: [],
    })),
  },
  latestVersions: Layer.Layer<ProviderLatestVersions.ProviderLatestVersions> = ProviderLatestVersions.layer,
) => {
  const readManifest = Effect.sync(() => (typeof manifest === "function" ? manifest() : manifest));
  return Layer.build(
    ProviderMaintenanceRunner.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ProviderRegistry.ProviderRegistry, registry),
          Layer.succeed(ModelManifest.ModelManifest, {
            current: readManifest,
            refresh: readManifest,
            forceRefresh: readManifest,
            refreshOnDemand: readManifest,
            refreshInBackground: Effect.void,
          }),
          latestVersions,
          NodeFileSystem.layer,
          // Layers memoize by reference, so a test that provides the gate shares it.
          ProviderInstallationGate.layer,
        ),
      ),
    ),
  ).pipe(Effect.map(Context.get(ProviderMaintenanceRunner.ProviderMaintenanceRunner)));
};

// Effect's spawner extends the real process.env, so a case sets it and returns what was there.
function replaceServerEnv(values: Record<string, string | undefined>) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return previous;
}

describe("providerMaintenanceRunner", () => {
  it.effect("runs the allowlisted provider update command and records success", () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(baseNativeCliProvider);
      const updater = yield* makeTestRunner(registry);

      const result = yield* updater.updateProvider(NATIVE_CLI_DRIVER);
      assert.deepStrictEqual(calls, [
        {
          command: "native-agent",
          args: ["update"],
        },
      ]);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      assert.deepStrictEqual(
        (yield* Ref.get(updateStatesRef)).map((state) => [state.status, state.message]),
        [
          ["queued", "Waiting for another provider update to finish."],
          ["running", "Checking for the latest version"],
          ["running", "Waiting for running provider work to finish."],
          ["running", "Running native-agent update"],
          ["running", "Verifying the installed version"],
          ["succeeded", "Provider updated."],
        ],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("a work lease shows as machine work until it is released", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-work-lease-" });
      assert.isFalse(yield* machineHasWork(directory));
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* workLease(directory);
          assert.isTrue(yield* machineHasWork(directory));
        }),
      );
      assert.isFalse(yield* machineHasWork(directory));
      assert.isFalse(yield* machineHasWork(`${directory}/missing`));
      yield* fileSystem.writeFileString(`${directory}/file`, "");
      assert.isTrue(yield* machineHasWork(`${directory}/file`));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("runs the update command without the server's AppImage runtime", () =>
    Effect.gen(function* () {
      const appDir = "/tmp/.mount_T3-CodXXXX";
      const runtime = {
        APPIMAGE: "/home/ada/T3-Code.AppImage",
        APPDIR: appDir,
        ARGV0: "/home/ada/T3-Code.AppImage",
        OWD: "/home/ada",
        LD_LIBRARY_PATH: `${appDir}/usr/lib`,
      };
      const keys = Object.keys(runtime);
      yield* Effect.acquireRelease(
        Effect.sync(() => replaceServerEnv(runtime)),
        (previous) => Effect.sync(() => replaceServerEnv(previous)),
      );
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const seenPath = path.join(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-update-env-" }),
        "seen",
      );
      const nodeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // The real spawner builds the child's environment; only the executable is swapped for one that reports it.
      const reportingSpawner = ChildProcessSpawner.make((command) =>
        nodeSpawner.spawn(
          ChildProcess.make(
            process.execPath,
            [
              "-e",
              `require("node:fs").appendFileSync(process.argv[1], JSON.stringify(${JSON.stringify(keys)}.filter((key) => key in process.env)) + "\\n")`,
              seenPath,
            ],
            command._tag === "StandardCommand" ? command.options : {},
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseNativeCliProvider);
        const updater = yield* makeTestRunner(registry);
        yield* updater.updateProvider(NATIVE_CLI_DRIVER);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("1.0.0"),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, reportingSpawner),
          ),
        ),
      );

      const seen = (yield* fileSystem.readFileString(seenPath)).trim().split("\n");
      assert.deepStrictEqual(seen, ["[]"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("allows Homebrew to fail a stalled download and retries after releasing its lock", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { registry } = yield* makeRegistry(baseProvider);
      const maintenance = makeProviderMaintenanceCapabilities({
        provider: CODEX_DRIVER,
        packageName: null,
        updateExecutable: "brew",
        updateArgs: ["upgrade", "--cask", "codex"],
        updateLockKey: "homebrew",
      });
      let curlConfigPath: string | undefined;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          assert(command._tag === "StandardCommand");
          const configPath = command.options.env?.HOMEBREW_CURLRC;
          assert(typeof configPath === "string");
          curlConfigPath = configPath;
          const config = yield* fileSystem.readFileString(curlConfigPath).pipe(Effect.orDie);
          assert.include(config, "speed-limit = 1");
          assert.include(config, "speed-time = 120");
          return mockHandle({ code: 1, stderr: "curl: (28) Operation too slow" });
        }),
      );
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(maintenance),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      for (let attempt = 0; attempt < 2; attempt++) {
        const result = yield* updater.updateProvider(CODEX_DRIVER);
        assert.equal(result.providers[0]?.updateState?.status, "failed");
        assert.include(result.providers[0]?.updateState?.output ?? "", "Operation too slow");
        assert(curlConfigPath);
        assert.isFalse(yield* fileSystem.exists(curlConfigPath));
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeFileSystem.layer,
          layerLatestVersionHttpClient("1.0.0"),
          Layer.succeed(HostProcess.Environment, {}),
          layerNonWindowsPlatform,
        ),
      ),
    ),
  );
  it.effect(
    "keeps a successful update when the binary is present but its version is unreadable",
    () => {
      return Effect.gen(function* () {
        const { registry, providersRef } = yield* makeRegistry(baseNativeCliProvider);
        const updater = yield* makeTestRunner({
          ...registry,
          refreshAfterUpdate: () =>
            Ref.updateAndGet(providersRef, (providers) =>
              providers.map((provider) => ({ ...provider, installed: true, version: null })),
            ),
        });

        const result = yield* updater.updateProvider(NATIVE_CLI_DRIVER);
        assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("1.0.0"),
            layerMockSpawner(() => ({ stdout: "updated" })),
          ),
        ),
      );
    },
  );

  it("splits installer output into clean status lines", () => {
    assert.deepStrictEqual(ProviderMaintenanceRunner.splitOutputLines("Down", "loading\r\n 5"), {
      lines: ["Downloading"],
      partialLine: " 5",
    });
    assert.strictEqual(
      ProviderMaintenanceRunner.toProgressLine("\u001b[1m==>\u001b[0m  Pouring"),
      "==> Pouring",
    );
    assert.strictEqual(ProviderMaintenanceRunner.toProgressLine(" \t "), null);
    assert.strictEqual(
      ProviderMaintenanceRunner.splitOutputLines("x".repeat(5_000), "y").partialLine.length,
      4_096,
    );
    assert.strictEqual(ProviderMaintenanceRunner.toProgressLine("x".repeat(300))?.length, 200);

    for (const redraw of [
      "\r",
      "\u001b[G",
      "\u001b[0G",
      "\u001b[1G",
      "\u001b[01G",
      "\u001b[999D",
      "\u001b[999D\u001b[J",
    ]) {
      const output = `first${redraw}second${redraw}last`;
      for (let boundary = 0; boundary <= output.length; boundary++) {
        let partialLine = "";
        for (const chunk of [output.slice(0, boundary), output.slice(boundary)]) {
          partialLine = ProviderMaintenanceRunner.splitOutputLines(partialLine, chunk).partialLine;
        }
        assert.strictEqual(ProviderMaintenanceRunner.toProgressLine(partialLine), "last");
      }
    }
    for (const incomplete of ["\u001b", "\u001b[", "\u001b[0", "\u001b[01"]) {
      assert.strictEqual(ProviderMaintenanceRunner.toProgressLine(`progress${incomplete}`), null);
    }
  });

  it.effect("reports the updater's error rather than a trailing hint after it", () =>
    Effect.forEach(
      [
        {
          stdout: "Current version: 2.1.310\nChecking for updates to latest version...\n",
          stderr: [
            "Error: Failed to install native update",
            "TelemetrySafeError: Failed to fetch version from https://downloads.claude.ai/claude-code-releases/latest after 3 attempt(s): Request failed with status code 403",
            'Try running "claude doctor" for diagnostics',
            "",
          ].join("\n"),
          reason: "Request failed with status code 403",
          hint: "claude doctor",
        },
        {
          stdout: "",
          stderr: [
            "Failed to check for updates",
            "Unable to fetch latest version from npm registry",
            "",
            "Possible causes:",
            "  • Network connectivity issues",
            "  • npm registry is unreachable",
            "  • Corporate proxy/firewall blocking npm",
            "",
            "Try:",
            "  • Check your internet connection",
            "  • Run with --debug flag for more details",
            "  • Manually check: npm view @anthropic-ai/claude-code version",
            "  • Check if you need to login: npm whoami",
            "",
          ].join("\n"),
          reason: "Failed to check for updates",
          hint: "npm whoami",
        },
      ],
      ({ stdout, stderr, reason, hint }) =>
        Effect.gen(function* () {
          const { registry } = yield* makeRegistry(baseNativeCliProvider);
          const updater = yield* makeTestRunner(registry);

          const result = yield* updater.updateProvider(NATIVE_CLI_DRIVER);
          const message = result.providers[0]?.updateState?.message ?? "";

          assert.include(message, reason);
          assert.notInclude(message, hint);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              layerNonWindowsPlatform,
              layerLatestVersionHttpClient("0.0.0"),
              layerMockSpawner(() => ({ stdout, stderr, code: 1 })),
            ),
          ),
        ),
      { discard: true },
    ),
  );

  // A native updater such as `claude update` downloads a ~300 MB binary and
  // prints nothing while it does. Killed mid-download, it leaves a truncated
  // binary behind that later updates mistake for an install.
  it.effect.each([
    { runFor: "2 hours", status: "succeeded", message: "Provider updated." },
  ] as const)("lets a slow installer run for $runFor", ({ runFor, status, message }) => {
    const started = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseNativeCliProvider);
      const updater = yield* makeTestRunner(registry);

      const update = yield* updater.updateProvider(NATIVE_CLI_DRIVER).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* TestClock.adjust(runFor);
      const result = yield* Fiber.join(update);

      assert.strictEqual(result.providers[0]?.updateState?.status, status);
      assert.strictEqual(result.providers[0]?.updateState?.message, message);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner(() => ({
            exitCode: Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.sleep(runFor)),
              Effect.as(ChildProcessSpawner.ExitCode(0)),
            ),
          })),
        ),
      ),
    );
  });

  it.effect("an update stopped by server shutdown ends failed instead of running forever", () => {
    const started = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(baseNativeCliProvider);
      const serverScope = yield* Scope.make();
      const updater = yield* makeTestRunner(registry).pipe(Scope.provide(serverScope));
      yield* updater.updateProvider(NATIVE_CLI_DRIVER).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* Scope.close(serverScope, Exit.void);
      const last = (yield* Ref.get(updateStatesRef)).at(-1);
      assert.deepStrictEqual(
        [last?.status, last?.message],
        ["failed", "Update stopped before it finished."],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner(() => ({
            exitCode: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
          })),
        ),
      ),
    );
  });

  it.effect("a shutdown while the final state is written still records it", () => {
    const writing = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(baseNativeCliProvider);
      const serverScope = yield* Scope.make();
      const updater = yield* makeTestRunner({
        ...registry,
        setProviderMaintenanceActionState: (input) =>
          input.state?.status === "succeeded"
            ? Deferred.succeed(writing, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(registry.setProviderMaintenanceActionState(input)),
              )
            : registry.setProviderMaintenanceActionState(input),
      }).pipe(Scope.provide(serverScope));

      yield* updater.updateProvider(NATIVE_CLI_DRIVER).pipe(Effect.forkScoped);
      yield* Deferred.await(writing);
      const shutdown = yield* Scope.close(serverScope, Exit.void).pipe(Effect.forkScoped);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(shutdown);

      assert.strictEqual((yield* Ref.get(updateStatesRef)).at(-1)?.status, "succeeded");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner(() => ({ stdout: "updated" })),
        ),
      ),
    );
  });
});

it.effect.each([
  {
    mode: "default-precurrent",
    version: "1.14.19",
    installation: { installedVersion: "1.14.20" },
    status: "succeeded",
  },
  {
    mode: "default",
    version: "1.14.19",
    installation: { installedVersion: "1.14.20" },
    status: "succeeded",
  },
  {
    mode: "targeted",
    version: "1.14.19",
    installation: { installedVersion: "1.14.20" },
    status: "succeeded",
  },
  {
    mode: "targeted-current",
    version: "1.14.20",
    installation: { installedVersion: "1.14.20" },
    status: "succeeded",
  },
  {
    mode: "unknown",
    version: "1.14.19",
    installation: { installedVersion: null },
    status: "unchanged",
  },
  { mode: "legacy", version: "1.14.20", installation: {}, status: "succeeded" },
] as const)(
  "verifies the $mode Pi update using the refreshed installation",
  ({ mode, version, installation, status }) => {
    const calls: string[] = [];
    const capabilities = lifecycleFor(PI_DRIVER);
    const pinnedCapabilities = {
      ...capabilities,
      update: { ...capabilities.update!, lockKey: "npm-global:/fixture" },
    };
    const manifest: ModelManifest.ModelManifestData = {
      version: 1,
      currentModels: {},
      compatibility: [
        {
          driver: PI_DRIVER,
          t3CodeRange: ">=0.0.42",
          recommendedVersion: "1.14.20",
          ranges: [{ range: "=1.14.20", status: "supported" }],
        },
      ],
    };
    return Effect.gen(function* () {
      const { registry, providersRef } = yield* makeRegistry({ ...basePiProvider, version });
      const httpClient = yield* HttpClient.HttpClient;
      const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
      const updater = yield* makeTestRunner(
        {
          ...registry,
          refreshInstance: () =>
            Ref.updateAndGet(providersRef, (providers) =>
              providers.map((provider) => ({
                ...provider,
                ...(mode === "default-precurrent" ? installation : {}),
                checkedAt: "2026-04-10T00:00:01.000Z",
              })),
            ),
          getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(pinnedCapabilities),
          refreshAfterUpdate: () =>
            Effect.gen(function* () {
              assert.strictEqual(calls.length, 1);
              const refreshed = yield* enrichProviderSnapshotWithVersionAdvisory(
                { ...basePiProvider, version, ...installation },
                pinnedCapabilities,
              ).pipe(
                Effect.provideService(HttpClient.HttpClient, httpClient),
                Effect.provideService(
                  ProviderLatestVersions.ProviderLatestVersions,
                  latestVersions,
                ),
              );
              return yield* Ref.updateAndGet(providersRef, (providers) =>
                providers.map((provider) => ({ ...provider, ...refreshed })),
              );
            }),
        },
        manifest,
      );

      const result = yield* updater.updateProvider({
        provider: PI_DRIVER,
        ...(mode.startsWith("default") ? {} : { targetVersion: "1.14.20" }),
      });

      assert.deepStrictEqual(
        calls,
        mode === "default-precurrent"
          ? []
          : [
              `npm install -g @earendil-works/pi-coding-agent@${mode.startsWith("default") ? "latest" : "1.14.20"}`,
            ],
      );
      const provider = result.providers[0];
      assert.ok(provider);
      assert.strictEqual(provider.updateState?.status, status);
      assert.strictEqual(provider.version, version);
      assert.strictEqual("installedVersion" in provider, mode !== "legacy");
      if (mode === "default-precurrent") return;
      assert.strictEqual(
        provider.versionAdvisory?.status,
        mode === "unknown" ? "unknown" : "current",
      );
      assert.strictEqual(
        provider.versionAdvisory?.currentVersion,
        mode === "unknown" ? null : "1.14.20",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          ProviderLatestVersions.layer,
          layerLatestVersionHttpClient("1.14.20"),
          layerMockSpawner((command, args) => {
            calls.push([command, ...args].join(" "));
            return { stdout: "installed" };
          }),
        ),
      ),
    );
  },
);

it.effect(
  "refuses unpinned updates when requireVerifiedLatestVersion lookup fails or is broken",
  () => {
    const calls: string[] = [];
    let channelVersion: string | null = null;
    const manifest: ModelManifest.ModelManifestData = {
      version: 1,
      currentModels: {},
      compatibility: [
        {
          driver: CODEX_DRIVER,
          t3CodeRange: ">=0.0.42",
          recommendedVersion: "1.5.22",
          ranges: [{ range: "=1.5.25", status: "broken" }],
        },
      ],
    };
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const capabilities = {
        ...makeProviderMaintenanceCapabilities({
          provider: CODEX_DRIVER,
          packageName: null,
          updateExecutable: "/home/dev/.local/bin/agy",
          updateArgs: ["update"],
          updateLockKey: "antigravity-path:/home/dev/.local/bin/agy",
          updateCommand: "agy update",
          latestVersion: null,
          lookupLatestVersion: Effect.sync(() => channelVersion),
        }),
        latestVersionCacheKey: "antigravity-cli-manifest",
        requireVerifiedLatestVersion: true,
      };
      const updater = yield* makeTestRunner(
        {
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(capabilities),
        },
        manifest,
      );

      const unverified = yield* updater.updateProvider({ provider: CODEX_DRIVER });
      assert.strictEqual(unverified.providers[0]?.updateState?.status, "failed");
      assert.match(unverified.providers[0]?.updateState?.message ?? "", /Could not verify/);
      assert.deepStrictEqual(calls, []);

      channelVersion = "1.5.25";
      const withdrawn = yield* updater.updateProvider({ provider: CODEX_DRIVER });
      assert.strictEqual(withdrawn.providers[0]?.updateState?.status, "failed");
      assert.match(withdrawn.providers[0]?.updateState?.message ?? "", /incompatible/);
      assert.deepStrictEqual(calls, []);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.5.22"),
          layerMockSpawner((_command, args) => {
            calls.push(args.join(" "));
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  },
);

it.effect(
  "rechecks requireVerifiedLatestVersion after waiting for active provider work to finish",
  () => {
    const calls: string[] = [];
    let channelVersion: string | null = "1.5.22";
    let markLatestBrokenOnLookup = false;
    const baseManifest: ModelManifest.ModelManifestData = {
      version: 1,
      currentModels: {},
      compatibility: [
        {
          driver: CODEX_DRIVER,
          t3CodeRange: ">=0.0.42",
          recommendedVersion: "1.5.22",
          ranges: [{ range: "=1.5.25", status: "broken" }],
        },
      ],
    };
    let currentManifest = baseManifest;
    return Effect.gen(function* () {
      let waitingForDrain = Deferred.makeUnsafe<void>();
      const { registry } = yield* makeRegistry();
      const capabilities = {
        ...makeProviderMaintenanceCapabilities({
          provider: CODEX_DRIVER,
          packageName: null,
          updateExecutable: "/home/dev/.local/bin/agy",
          updateArgs: ["update"],
          updateLockKey: "antigravity-path:/home/dev/.local/bin/agy",
          updateCommand: "agy update",
          latestVersion: null,
          lookupLatestVersion: Effect.sync(() => {
            if (markLatestBrokenOnLookup) {
              currentManifest = {
                ...baseManifest,
                compatibility: [
                  {
                    driver: CODEX_DRIVER,
                    t3CodeRange: ">=0.0.42",
                    recommendedVersion: "1.5.21",
                    ranges: [
                      { range: "=1.5.25", status: "broken" },
                      { range: "=1.5.22", status: "broken" },
                    ],
                  },
                ],
              };
            }
            return channelVersion;
          }),
        }),
        latestVersionCacheKey: "antigravity-cli-manifest",
        requireVerifiedLatestVersion: true,
      };
      const updater = yield* makeTestRunner(
        {
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(capabilities),
          setProviderMaintenanceActionState: (input) =>
            registry
              .setProviderMaintenanceActionState(input)
              .pipe(
                Effect.tap(() =>
                  input.state?.message === "Waiting for running provider work to finish."
                    ? Deferred.succeed(waitingForDrain, undefined).pipe(Effect.asVoid)
                    : Effect.void,
                ),
              ),
        },
        () => currentManifest,
      );
      const gate = yield* ProviderInstallationGate.ProviderInstallationGate;

      const runWithPostDrainVersion = (
        nextVersion: string | null,
        options?: { readonly breakDuringRecheck?: boolean },
      ) =>
        Effect.gen(function* () {
          currentManifest = baseManifest;
          markLatestBrokenOnLookup = false;
          channelVersion = "1.5.22";
          waitingForDrain = Deferred.makeUnsafe<void>();
          const workStarted = Deferred.makeUnsafe<void>();
          const releaseWork = Deferred.makeUnsafe<void>();
          const activeWork = yield* gate
            .execute(
              CODEX_INSTANCE_ID,
              Deferred.succeed(workStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseWork)),
              ),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(workStarted);

          const updateFiber = yield* updater
            .updateProvider({ provider: CODEX_DRIVER })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(waitingForDrain);
          channelVersion = nextVersion;
          markLatestBrokenOnLookup = options?.breakDuringRecheck ?? false;
          yield* Deferred.succeed(releaseWork, undefined);
          yield* Fiber.join(activeWork);
          return yield* Fiber.join(updateFiber);
        });

      const unverified = yield* runWithPostDrainVersion(null);
      assert.strictEqual(unverified.providers[0]?.updateState?.status, "failed");
      assert.match(unverified.providers[0]?.updateState?.message ?? "", /Could not verify/);
      assert.deepStrictEqual(calls, []);

      const withdrawn = yield* runWithPostDrainVersion("1.5.25");
      assert.strictEqual(withdrawn.providers[0]?.updateState?.status, "failed");
      assert.match(withdrawn.providers[0]?.updateState?.message ?? "", /incompatible/);
      assert.deepStrictEqual(calls, []);

      const manifestUpdatedDuringLookup = yield* runWithPostDrainVersion("1.5.22", {
        breakDuringRecheck: true,
      });
      assert.strictEqual(manifestUpdatedDuringLookup.providers[0]?.updateState?.status, "failed");
      assert.match(
        manifestUpdatedDuringLookup.providers[0]?.updateState?.message ?? "",
        /incompatible/,
      );
      assert.deepStrictEqual(calls, []);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ProviderInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.5.22"),
          layerMockSpawner((_command, args) => {
            calls.push(args.join(" "));
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  },
);
