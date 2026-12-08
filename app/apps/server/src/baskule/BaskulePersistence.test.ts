import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import { setupInjected } from "./BaskulePersistence.ts";

describe("hosted migration fast path", () => {
  it.effect("initializes a fresh database and skips the migrator only for complete history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setupInjected(runMigrations());
      yield* setupInjected(Effect.die("current history must skip the migrator"));
      expect((yield* sql`PRAGMA foreign_keys`)[0]?.foreign_keys).toBe(1);

      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 55`;
      expect(Exit.isFailure(yield* Effect.exit(setupInjected(runMigrations())))).toBe(true);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
