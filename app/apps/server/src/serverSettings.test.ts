import * as ServerSettings from "./serverSettings.ts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { redactConfiguredUrl } from "@t3tools/shared/httpObservability";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";

it.effect("loads saved settings and preserves unrecognized provider drivers", () =>
  Effect.gen(function* () {
    const { settingsPath } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(
      settingsPath,
      JSON.stringify({
        continueThreadsAfterServerUpdate: true,
        providerInstances: {
          pi: { driver: "pi", enabled: true },
          future: { driver: "future", enabled: false },
        },
      }),
    );

    const settings = yield* ServerSettings.readServerSettingsFromDisk;
    assert.isTrue(settings.continueThreadsAfterServerUpdate);
    assert.deepStrictEqual(settings.providerInstances, {
      [ProviderInstanceId.make("pi")]: { driver: ProviderDriverKind.make("pi"), enabled: true },
      [ProviderInstanceId.make("future")]: {
        driver: ProviderDriverKind.make("future"),
        enabled: false,
      },
    });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-settings-provider-" }),
        ManagedPolicy.layerTest(),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

it.effect(
  "shows clients saved OTLP URLs redacted and keeps them when the redacted form is saved back",
  () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const tracesUrl = "https://user:otlp-password@otel.example/v1/traces?api_key=otlp-key";
      const metricsUrl = "http://localhost:4318/v1/metrics";
      const saved = yield* serverSettings.updateSettings({
        observability: { otlpTracesUrl: tracesUrl, otlpMetricsUrl: metricsUrl },
      });

      const client = ServerSettings.redactServerSettingsForClient(saved);
      assert.notInclude(JSON.stringify(client), "otlp-password");
      assert.notInclude(JSON.stringify(client), "otlp-key");
      assert.equal(client.observability.otlpMetricsUrl, metricsUrl);
      assert.equal(client.observability.otlpTracesUrl, redactConfiguredUrl(tracesUrl));

      const echoed = yield* serverSettings.updateSettings({ observability: client.observability });
      assert.equal(echoed.observability.otlpTracesUrl, tracesUrl);
      assert.equal(echoed.observability.otlpMetricsUrl, metricsUrl);
    }).pipe(
      Effect.provide(
        ServerSettings.layer.pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-settings-otlp-" }),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.effect("keeps MCP server secrets in the secret store for the environment and each project", () =>
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const projectId = ProjectId.make("project-mcp");
    const stdio = (token: string) => ({
      enabled: true,
      transport: {
        type: "stdio" as const,
        command: "npx",
        args: ["-y", "@supabase/mcp-server-supabase"],
        env: [
          { name: "SUPABASE_ACCESS_TOKEN", value: token, sensitive: true },
          { name: "READ_ONLY", value: "true", sensitive: false },
        ],
      },
    });

    const saved = yield* serverSettings.updateSettings({
      mcpServers: { supabase: stdio("env-token") },
      projectSettingsOverrides: {
        [projectId]: { mcpServers: { supabase: stdio("project-token") } },
      },
    });
    // The server reads real values.
    const envVars = (settings: typeof saved, scope: "env" | "project") => {
      const server =
        scope === "env"
          ? settings.mcpServers.supabase
          : settings.projectSettingsOverrides[projectId]?.mcpServers?.supabase;
      return server?.transport?.type === "stdio" ? server.transport.env : [];
    };
    assert.equal(envVars(saved, "env")[0]?.value, "env-token");
    assert.equal(envVars(saved, "project")[0]?.value, "project-token");

    // Neither the file nor a client sees them; plain values stay readable.
    const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
    assert.notInclude(raw, "env-token");
    assert.notInclude(raw, "project-token");
    const forClient = ServerSettings.redactServerSettingsForClient(saved);
    assert.deepEqual(envVars(forClient, "env"), [
      { name: "SUPABASE_ACCESS_TOKEN", value: "", sensitive: true, valueRedacted: true },
      { name: "READ_ONLY", value: "true", sensitive: false },
    ]);
    assert.equal(envVars(forClient, "project")[0]?.value, "");

    // Echoing the redacted server back (an edit that changed only args) keeps its secret.
    const echoed = forClient.mcpServers.supabase!;
    yield* serverSettings.updateSettings({
      mcpServers: {
        supabase: {
          ...echoed,
          transport: { ...echoed.transport, args: ["--read-only"] } as never,
        },
      },
    });
    assert.equal(envVars(yield* serverSettings.getSettings, "env")[0]?.value, "env-token");

    // Removing the environment server drops its secret, not the project's.
    const removed = yield* serverSettings.updateSettings({ mcpServers: { supabase: null } });
    assert.isUndefined(removed.mcpServers.supabase);
    assert.equal(envVars(removed, "project")[0]?.value, "project-token");
  }).pipe(
    Effect.provide(
      ServerSettings.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-settings-mcp-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);
