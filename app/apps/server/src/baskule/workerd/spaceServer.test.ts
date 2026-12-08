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
