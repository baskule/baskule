import { expect, it } from "@effect/vitest";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../../persistence/Migrations.ts";
import { BASKULE_IDENTITY_HEADER, encodeBaskuleIdentity } from "../identity.ts";
import * as DoSql from "./doSqlClient.ts";
import { readSpaceShell } from "./spaceServer.ts";
import { makeFakeDoStorage } from "./testing/fakeDoStorage.ts";

it.live("reads the committed shell from a migrated space without starting its server", () =>
  Effect.gen(function* () {
    const storage = yield* Effect.acquireRelease(Effect.sync(makeFakeDoStorage), (storage) =>
      Effect.sync(() => storage.db.close()),
    );
    const database = yield* DoSql.make(storage);
    yield* runMigrations().pipe(Effect.provideService(SqlClient.SqlClient, database.client));
    storage.db.exec("PRAGMA query_only = ON");

    const response = yield* Effect.promise(() =>
      readSpaceShell(
        new Request("http://space/api/orchestration/shell", {
          headers: {
            [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
            [BASKULE_IDENTITY_HEADER]: encodeBaskuleIdentity({
              userId: "user",
              name: "User",
              email: "user@example.test",
              role: "member",
              sessionId: "session",
              spaceRole: "owner",
            }),
          },
        }),
        database,
      ),
    );

    expect(response?.status).toBe(200);
    if (!response) return;
    const snapshot = yield* Effect.promise(() => response.json());
    expect(snapshot).toMatchObject({
      snapshotSequence: 0,
      projects: [],
      threads: [],
      archivedThreads: [],
    });
  }).pipe(Effect.scoped),
);

it.live("upgrades the released SpaceCell migration ledger and keeps stored tool references", () =>
  Effect.gen(function* () {
    const storage = yield* Effect.acquireRelease(Effect.sync(makeFakeDoStorage), (storage) =>
      Effect.sync(() => storage.db.close()),
    );
    const initial = yield* DoSql.make(storage);
    yield* runMigrations({ toMigrationInclusive: 130 }).pipe(
      Effect.provideService(SqlClient.SqlClient, initial.client),
    );
    const base64 = Buffer.alloc(3_000, 7).toString("base64");
    const payload = JSON.stringify({
      type: "dynamic_tool",
      viewedImagePath: "/sandbox/space/chats/screenshot.png",
      output: {
        type: "image",
        file: { base64, type: "image/png" },
      },
    });
    yield* initial.client`
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
      ) VALUES ('tool-1', 'chat-1', 1, 'dynamic_tool', 'completed', '2026-12-01T00:00:00Z', ${payload})
    `;

    const updated = yield* DoSql.make(storage);
    const migrate = runMigrations().pipe(
      Effect.provideService(SqlClient.SqlClient, updated.client),
    );
    expect(yield* migrate).toEqual([
      [132, "DropCommandReceiptSequenceIndex"],
      [133, "StripStoredToolOutputImageBytes"],
      [134, "RefreshLinkLabelSearchText"],
      [135, "ScheduledTaskGateScript"],
      [136, "DropUnusedNodeAndTurnItemIndexes"],
      [137, "EffectClaimIndex"],
      [138, "ActiveShellIndexDelegatedFrom"],
      [139, "TurnItemFoldPlanningIndexes"],
      [140, "LimitRecoveryWakeIndex"],
      [142, "ThreadWorktreeLookupIndex"],
      [144, "ScheduledTaskSendMode"],
      [145, "SubagentResultTransferIndex"],
      [146, "EffectOutboxPruneIndex"],
      [150, "ActiveThreadGroupIndex"],
      [151, "WebhookTaskDueIndex"],
      [152, "GuestShareLookupIndex"],
      [157, "FreshContextRunIndex"],
      [159, "LiveRunForkIndex"],
      [160, "ProjectSettledThreadsIndex"],
      [161, "TimelineHistoryReadIndexes"],
      [162, "LegacyCommandReceiptsIndex"],
      [163, "ThreadMessageCjkSearch"],
    ]);

    const [item] = yield* updated.client<{ thread_id: string; payload_json: string }>`
      SELECT thread_id, payload_json FROM orchestration_v2_projection_turn_items
      WHERE turn_item_id = 'tool-1'
    `;
    expect(item?.thread_id).toBe("chat-1");
    expect(item?.payload_json).toContain("/sandbox/space/chats/screenshot.png");
    expect(item?.payload_json).not.toContain(base64);
    expect(yield* migrate).toEqual([]);
  }).pipe(Effect.scoped),
);
