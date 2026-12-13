import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { layerIdAllocator } from "./ProviderOrchestrationAdapterInfrastructure.ts";

it.effect("subagent threads stored under a legacy id keep it when re-derived", () =>
  Effect.gen(function* () {
    const stored = {
      driver: ProviderDriverKind.make("claudeAgent"),
      nativeThreadId: "parent:task-1",
    };
    const legacyId = IdAllocator.deriveThreadFromProviderThread(stored);
    const layerStored = Layer.effectDiscard(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES (
            ${legacyId}, 'project-1', 'Subagent', 'claudeAgent', 'full-access', 'default',
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}'
          )
        `;
      }),
    ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
    const ids = yield* IdAllocator.IdAllocatorV2.pipe(
      Effect.provide(
        layerIdAllocator.pipe(
          Layer.provide(Layer.merge(layerStored, NodeCrypto.layerSecureRandom)),
        ),
      ),
    );

    assert.strictEqual(ids.derive.subagentThread(stored), legacyId);
    assert.match(
      ids.derive.subagentThread({ ...stored, nativeThreadId: "parent:task-2" }),
      /^thread:subagent:[0-9a-f]{16}$/,
    );
  }),
);

it.live("runs a command through the process launcher CLI fast path", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const executable = yield* HostProcess.ExecutablePath;
      const entry = yield* path.fromFileUrl(new URL("../bin.ts", import.meta.url));
      const context = yield* Layer.build(
        NodeChildProcessSpawner.layerProxyProcess({
          executable,
          args: [entry, "__process-launcher"],
          responseTimeout: "10 seconds",
        }),
      );
      yield* Effect.gen(function* () {
        const proxy = yield* NodeChildProcessSpawner.ProxyProcess;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const output = yield* spawner.string(
          ChildProcess.make(executable, ["-e", "process.stdout.write('launcher ready')"]),
        );
        assert.strictEqual(output, "launcher ready");
        assert.isTrue(Option.isSome(yield* proxy.currentPid));
      }).pipe(Effect.provideContext(context));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
