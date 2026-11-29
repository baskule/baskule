import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const hasOpenCodeStorage = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* sql`
    SELECT 1 FROM sqlite_master
    WHERE type = 'table' AND name IN ('session', 'session_v2')
      AND instr(lower(sql), 'project_id') > 0
  `;
  return engine.length > 0;
});

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE IF EXISTS session_part`;
  yield* sql`DROP TABLE IF EXISTS session_message`;
  yield* sql`DROP TABLE IF EXISTS session_entry`;
  yield* sql`DROP TABLE IF EXISTS session_inbox`;
  yield* sql`DROP TABLE IF EXISTS session_input`;
  yield* sql`DROP TABLE IF EXISTS session_pending`;
  yield* sql`DROP TABLE IF EXISTS session_context_epoch`;
  yield* sql`DROP TABLE IF EXISTS instruction_state`;
  yield* sql`DROP TABLE IF EXISTS instruction_entry`;
  yield* sql`DROP TABLE IF EXISTS instruction_blob`;
  yield* sql`DROP TABLE IF EXISTS blob_ref`;
  yield* sql`DROP TABLE IF EXISTS blob`;
  yield* sql`DROP TABLE IF EXISTS schedule`;
  yield* sql`DROP TABLE IF EXISTS job`;
  yield* sql`DROP TABLE IF EXISTS part`;
  yield* sql`DROP TABLE IF EXISTS message`;
  yield* sql`DROP TABLE IF EXISTS todo`;
  yield* sql`DROP TABLE IF EXISTS session_share`;
  yield* sql`DROP TABLE IF EXISTS session_v2`;
  yield* sql`DROP TABLE IF EXISTS session`;
  yield* sql`DROP TABLE IF EXISTS permission`;
  yield* sql`DROP TABLE IF EXISTS project_directory`;
  yield* sql`DROP TABLE IF EXISTS worktree`;
  yield* sql`DROP TABLE IF EXISTS workspace`;
  yield* sql`DROP TABLE IF EXISTS project`;
  yield* sql`DROP TABLE IF EXISTS event`;
  yield* sql`DROP TABLE IF EXISTS event_sequence`;
  yield* sql`DROP TABLE IF EXISTS account_state`;
  yield* sql`DROP TABLE IF EXISTS account`;
  yield* sql`DROP TABLE IF EXISTS control_account`;
  yield* sql`DROP TABLE IF EXISTS credential`;
  yield* sql`DROP TABLE IF EXISTS kv`;
  yield* sql`DROP TABLE IF EXISTS data_migration`;
  yield* sql`DROP TABLE IF EXISTS __drizzle_migrations`;
  yield* sql`DROP TABLE IF EXISTS migration`;
});
