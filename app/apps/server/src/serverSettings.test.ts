import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "./config.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import { readServerSettingsFromDisk } from "./serverSettings.ts";

it.effect("loads saved settings and ignores retired provider instances", () =>
  Effect.gen(function* () {
    const { settingsPath } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(
      settingsPath,
      JSON.stringify({
        continueThreadsAfterServerUpdate: true,
        providerInstances: {
          old: { driver: "opencode", config: { serverPassword: "retired-secret" } },
          oldMalformed: { driver: "opencode", environment: "retired-config" },
          pi: { driver: "pi", enabled: true },
          future: { driver: "future", enabled: false },
        },
      }),
    );

    const settings = yield* readServerSettingsFromDisk;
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
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-retired-provider-" }),
        ManagedPolicy.layerTest(),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);
