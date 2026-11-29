// @effect-diagnostics nodeBuiltinImport:off -- the launcher fast path requires a Node IPC channel.
import * as NodeChildProcess from "node:child_process";
import { once } from "node:events";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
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
      Effect.provide(layerIdAllocator.pipe(Layer.provide(layerStored))),
    );

    assert.strictEqual(ids.derive.subagentThread(stored), legacyId);
    assert.match(
      ids.derive.subagentThread({ ...stored, nativeThreadId: "parent:task-2" }),
      /^thread:subagent:[0-9a-f]{16}$/,
    );
  }),
);

it.live("starts the process launcher CLI fast path and exits when its IPC channel closes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const executable = yield* HostProcess.ExecutablePath;
      const entry = yield* path.fromFileUrl(new URL("../bin.ts", import.meta.url));
      const child = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeChildProcess.fork(entry, ["__process-launcher"], {
            execPath: executable,
            execArgv: [],
            stdio: ["ignore", "ignore", "inherit", "ipc"],
          }),
        ),
        (child) =>
          Effect.sync(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          }),
      );
      yield* Effect.promise(async (signal) => {
        const exited = once(child, "exit", { signal });
        const [ready] = await Promise.race([
          once(child, "message", { signal }),
          exited.then(([code, exitSignal]) => {
            throw new Error(`Process launcher exited before ready (${code ?? exitSignal})`);
          }),
        ]);
        assert.deepStrictEqual(ready, { type: "ready" });
        child.disconnect();
        assert.deepStrictEqual(await exited, [0, null]);
      });
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
