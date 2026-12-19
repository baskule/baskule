import * as Exit from "effect/Exit";
import { assert, it } from "@effect/vitest";
import { EventId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import * as EventSink from "../EventSink.ts";
import * as EventStore from "../EventStore.ts";
import * as LegacyV1ThreadImporter from "./LegacyV1ThreadImporter.ts";
import * as ProjectionMaintenance from "../ProjectionMaintenance.ts";
import * as ProjectionReplay from "../../../testkit/ProjectionReplay.ts";
import * as ProjectionStore from "../ProjectionStore.ts";

import { layerReaderDatabase } from "../../persistence/testkit/SqliteRouting.ts";

const layerDatabase = layerReaderDatabase;
const layerEventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(layerDatabase));
const layerProjectionStoreProvided = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(layerDatabase),
);
const layerStoresProvided = Layer.mergeAll(
  layerDatabase,
  layerEventStoreProvided,
  layerProjectionStoreProvided,
);
const layerEventSinkProvided = EventSink.layer.pipe(Layer.provide(layerStoresProvided));
const layerImporterProvided = LegacyV1ThreadImporter.layer.pipe(
  Layer.provide(Layer.mergeAll(layerStoresProvided, layerEventSinkProvided)),
);
const layerProjectionReplayProvided = ProjectionReplay.layer.pipe(
  Layer.provide(layerStoresProvided),
);
const layerTest = Layer.mergeAll(
  layerStoresProvided,
  layerEventSinkProvided,
  layerImporterProvided,
  layerProjectionReplayProvided,
  ProjectionMaintenance.layer.pipe(Layer.provide(layerDatabase)),
);

const seedLegacyThreads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threadIds = [ThreadId.make("thread:first"), ThreadId.make("thread:later")];
  yield* sql`
    INSERT INTO projection_projects (
      project_id, title, workspace_root, scripts_json, created_at, updated_at
    ) VALUES (
      'project:background', 'Legacy project', '/tmp/legacy-background', '[]',
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
    )
  `;
  for (const threadId of threadIds) {
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, runtime_mode,
        interaction_mode, created_at, updated_at
      ) VALUES (
        ${threadId}, 'project:background', 'Legacy thread',
        '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', 'default',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      )
    `;
    yield* sql`
      INSERT INTO projection_thread_messages (
        message_id, thread_id, role, text, is_streaming, created_at, updated_at
      ) VALUES
        (${`${threadId}:old`}, ${threadId}, 'user', 'Old question', 0,
          '2026-01-01T01:00:00.000Z', '2026-01-01T01:00:00.000Z'),
        (${`${threadId}:latest`}, ${threadId}, 'user', 'Latest question', 0,
          '2026-01-02T01:00:00.000Z', '2026-01-02T01:00:00.000Z')
    `;
  }
});

it.effect("resumes interrupted transcript batches after pruning removes their message events", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:first");
    yield* seedLegacyThreads;
    const replies = Arr.makeBy(51, (index) => ({
      message_id: `reply:${String(index).padStart(2, "0")}`,
      thread_id: threadId,
      role: "assistant",
      text: `Reply ${index}`,
      is_streaming: 0,
      created_at: "2026-01-01T12:00:00.000Z",
      updated_at: "2026-01-01T12:00:00.000Z",
    }));
    yield* sql`INSERT INTO projection_thread_messages ${sql.insert(replies)}`;
    yield* importer.reconcileShells;

    yield* sql`
      CREATE TEMP TRIGGER interrupt_batch
      BEFORE INSERT ON orchestration_v2_projection_turn_items WHEN NEW.ordinal = 52
      BEGIN
        SELECT RAISE(ABORT, 'interrupted during the second batch');
      END
    `;
    yield* importer.ensureTranscript(threadId).pipe(Effect.flip);
    yield* sql`DROP TRIGGER interrupt_batch`;
    // Only the first batch and the shell preview committed. The second batch reserved positions.
    const partial = yield* projections.getThreadProjection(threadId);
    assert.equal(partial.messages.length, 51);
    assert.equal(partial.turnItems.length, 51);

    yield* sql`
      CREATE TEMP TRIGGER interrupt_import
      BEFORE UPDATE OF transcript_imported_at ON orchestration_v2_legacy_imports
      BEGIN
        SELECT RAISE(ABORT, 'interrupted before marking the transcript complete');
      END
    `;
    yield* importer.ensureTranscript(threadId).pipe(Effect.flip);
    yield* sql`DROP TRIGGER interrupt_import`;

    yield* maintenance.pruneEventStore();
    yield* TestClock.adjust("1 day");
    yield* maintenance.pruneEventStore();
    assert.deepStrictEqual(
      yield* sql`
        SELECT event_type FROM orchestration_events
        WHERE event_id IN ('migration:v1:message:reply:50', 'migration:v1:turn-item:reply:50')
      `,
      [{ event_type: "turn-item.updated" }],
    );

    assert.deepStrictEqual(yield* importer.ensureTranscript(threadId), {
      importedThreadCount: 1,
      importedMessageCount: 0,
    });
    const projection = yield* projections.getThreadProjection(threadId);
    const expected = ["Old question", ...replies.map((reply) => reply.text), "Latest question"];
    assert.deepStrictEqual(
      projection.messages.map((message) => message.text),
      expected,
    );
    assert.deepStrictEqual(
      projection.turnItems.map((item) => item.ordinal),
      expected.map((_, index) => index + 1),
    );
    assert.deepStrictEqual(
      yield* sql`
        SELECT imported_message_count FROM orchestration_v2_legacy_imports
        WHERE thread_id = ${threadId} AND transcript_imported_at IS NOT NULL
      `,
      [{ imported_message_count: expected.length }],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "imports historical string-array options without rewriting legacy rows or duplicating retries",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const replay = yield* ProjectionReplay.ProjectionReplay;
      const threadId = ThreadId.make("thread:historical-options");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
        options: [
          { id: "variant", value: "high" },
          { id: "thinking", value: true },
          { id: "fast", value: false },
        ],
      };
      const legacyJson = JSON.stringify({
        ...modelSelection,
        options: JSON.stringify(modelSelection.options),
      });
      yield* sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at
      ) VALUES (
        'project:historical-options', 'Historical project', '/tmp/historical-options', '[]',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      )
    `;
      yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, runtime_mode,
        interaction_mode, created_at, updated_at
      ) VALUES (
        ${threadId}, 'project:historical-options', 'Historical thread', ${legacyJson},
        'full-access', 'default', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      )
    `;
      yield* sql`
      INSERT INTO projection_thread_messages (
        message_id, thread_id, role, text, is_streaming, created_at, updated_at
      ) VALUES (
        'message:historical-options', ${threadId}, 'user', 'Keep this question', 0,
        '2026-01-01T01:00:00.000Z', '2026-01-01T01:00:00.000Z'
      )
    `;
      const sourceBefore =
        yield* sql`SELECT * FROM projection_threads WHERE thread_id = ${threadId}`;
      const messagesBefore = yield* sql`
      SELECT * FROM projection_thread_messages WHERE thread_id = ${threadId}
    `;
      const failed = yield* importer.reconcileShells.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          const [query] = statement.compile();
          return query.includes("INSERT INTO orchestration_v2_legacy_imports")
            ? Effect.die("import marker write failed")
            : Effect.succeed(statement);
        }),
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(failed));
      assert.deepStrictEqual(yield* sql`SELECT * FROM orchestration_v2_legacy_imports`, []);
      assert.deepStrictEqual(yield* sql`SELECT * FROM orchestration_events`, []);
      assert.deepStrictEqual(yield* sql`SELECT * FROM orchestration_v2_projection_threads`, []);

      assert.deepStrictEqual(yield* importer.reconcileShells, {
        importedThreadCount: 1,
        importedMessageCount: 1,
      });
      const projection = yield* projections.getThreadProjection(threadId);
      assert.deepStrictEqual(projection.thread.modelSelection, modelSelection);
      assert.deepStrictEqual(
        projection.messages.map((message) => message.text),
        ["Keep this question"],
      );
      assert.deepStrictEqual(
        yield* sql`
        SELECT json_type(payload_json, '$.modelSelection.options') AS options_type,
          json_extract(payload_json, '$.modelSelection') AS model_selection
        FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
      `,
        [{ options_type: "array", model_selection: JSON.stringify(modelSelection) }],
      );
      assert.deepStrictEqual(
        yield* sql`
        SELECT json_type(payload_json, '$.modelSelection.options') AS options_type,
          json_extract(payload_json, '$.modelSelection') AS model_selection
        FROM orchestration_events WHERE stream_id = ${threadId} AND event_type = 'thread.created'
      `,
        [{ options_type: "array", model_selection: JSON.stringify(modelSelection) }],
      );
      const eventsBefore = yield* sql`SELECT * FROM orchestration_events ORDER BY sequence`;
      const importsBefore = yield* sql`SELECT * FROM orchestration_v2_legacy_imports`;
      assert.lengthOf(importsBefore, 1);
      assert.deepStrictEqual(yield* importer.reconcileShells, {
        importedThreadCount: 0,
        importedMessageCount: 0,
      });
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM orchestration_events ORDER BY sequence`,
        eventsBefore,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM orchestration_v2_legacy_imports`,
        importsBefore,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM projection_threads WHERE thread_id = ${threadId}`,
        sourceBefore,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM projection_thread_messages WHERE thread_id = ${threadId}`,
        messagesBefore,
      );
      assert.isTrue((yield* replay.rebuild).valid);
      assert.deepStrictEqual(
        (yield* projections.getThreadProjection(threadId)).thread.modelSelection,
        modelSelection,
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "keeps hydrating later transcripts after a defect and leaves the failed thread pending",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* seedLegacyThreads;
      yield* importer.reconcileShells;

      yield* importer.importPendingTranscripts.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          const [query, params] = statement.compile();
          return query.includes("FROM projection_thread_messages") &&
            params.includes("thread:first")
            ? Effect.die("transcript read failed")
            : Effect.succeed(statement);
        }),
      );

      const later = yield* projections.getThreadProjection(ThreadId.make("thread:later"));
      assert.deepStrictEqual(
        later.messages.map((message) => message.text),
        ["Old question", "Latest question"],
      );
      assert.deepStrictEqual(
        yield* sql`
          SELECT thread_id, transcript_imported_at, last_error FROM orchestration_v2_legacy_imports
          WHERE transcript_imported_at IS NULL OR last_error IS NOT NULL
        `,
        [
          {
            thread_id: "thread:first",
            transcript_imported_at: null,
            last_error: "Transcript hydration failed; retry on next open.",
          },
        ],
      );
    }).pipe(Effect.provide(layerTest)),
);

// regression: #30813 a malformed V1 timestamp stopped the server from starting
it.effect("imports legacy rows with malformed timestamps and keeps the archive marker", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const malformed = "2026-07-13T14:13:00.3NZ";
    yield* sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at
      ) VALUES (
        'project:malformed', 'Legacy project', '/tmp/legacy-malformed', '[]',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      )
    `;
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, runtime_mode,
        interaction_mode, created_at, updated_at, archived_at
      ) VALUES (
        'thread:malformed', 'project:malformed', 'Legacy thread',
        '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', 'default',
        '2026-07-13T14:00:00.000Z', ${malformed}, ${malformed}
      )
    `;
    yield* sql`
      INSERT INTO projection_thread_messages (
        message_id, thread_id, role, text, is_streaming, created_at, updated_at
      ) VALUES (
        'message:malformed', 'thread:malformed', 'user', 'Question', 0,
        ${malformed}, '2026-07-13T14:13:00.000Z'
      )
    `;

    assert.deepStrictEqual(yield* importer.reconcileShells, {
      importedThreadCount: 1,
      importedMessageCount: 1,
    });
    const projection = yield* projections.getThreadProjection(ThreadId.make("thread:malformed"));
    assert.isNotNull(projection.thread.archivedAt);
    assert.deepStrictEqual(
      projection.messages.map((message) => message.text),
      ["Question"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("caches the absent legacy transcript for a native V2 thread", () =>
  Effect.gen(function* () {
    const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:v2-born");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:v2-born"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            id: threadId,
            projectId: ProjectId.make("project:v2-born"),
            title: "Native V2 thread",
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model: "gpt-6" },
            createdBy: "user",
            creationSource: "web",
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
      ],
    });
    const before = yield* projections.getThreadProjection(threadId);
    let legacyLookups = 0;
    for (let read = 0; read < 3; read++) {
      const summary = yield* importer.ensureTranscript(threadId).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          const [query, parameters] = statement.compile();
          if (
            query.includes("FROM orchestration_v2_legacy_imports") &&
            parameters[0] === threadId
          ) {
            legacyLookups++;
          }
          return Effect.succeed(statement);
        }),
      );
      assert.deepStrictEqual(summary, { importedThreadCount: 0, importedMessageCount: 0 });
    }
    assert.equal(legacyLookups, 1);
    assert.deepStrictEqual(yield* projections.getThreadProjection(threadId), before);
  }).pipe(Effect.provide(layerTest)),
);
