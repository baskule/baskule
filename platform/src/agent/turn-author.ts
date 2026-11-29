import { Effect, Scheduler } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";

export interface TurnAuthor { id: string; name: string }
type Row = Record<string, unknown>;
type Query = (sql: string, bindings: readonly unknown[]) => Promise<readonly Row[]>;

/** Reads through the cell's shared SQL client, including its transaction semaphore. */
export function authorQuery(client: unknown): Query {
  return (sql, bindings) => Effect.runPromise((client as SqlClient).unsafe<Row>(sql, bindings), { scheduler: new Scheduler.MixedScheduler("sync") });
}

export async function resolveRunAuthor(runId: string, query: Query): Promise<TurnAuthor | undefined> {
  const messages = await query(`WITH RECURSIVE ancestors(run_id,thread_id,task_id,depth) AS (
    SELECT run_id,thread_id,json_extract(payload_json,'$.delegatedTaskId'),0 FROM orchestration_v2_projection_runs WHERE run_id=?
    UNION ALL
    SELECT r.run_id,r.thread_id,json_extract(r.payload_json,'$.delegatedTaskId'),a.depth+1 FROM ancestors a
      JOIN orchestration_v2_projection_subagents s ON s.child_thread_id=a.thread_id AND a.task_id=s.subagent_id
      JOIN orchestration_v2_projection_runs r ON r.run_id=s.run_id WHERE a.depth<32
    ) SELECT m.payload_json AS message FROM ancestors a
      JOIN orchestration_v2_projection_runs r ON r.run_id=a.run_id
      JOIN orchestration_v2_projection_messages m ON m.message_id=json_extract(r.payload_json,'$.userMessageId')
      ORDER BY a.depth`, [runId]);
  for (const row of messages) {
    const message = JSON.parse(String(row.message)) as { author?: TurnAuthor };
    if (message.author?.id) return message.author;
  }
}

export async function activePiRun(sessionFile: string, query: Query) {
  if (!(await query("SELECT 1 FROM sqlite_master WHERE name='orchestration_v2_projection_runs'", [])).length) return;
  const [row] = await query(`SELECT r.run_id,r.thread_id FROM orchestration_v2_projection_provider_threads p
    JOIN orchestration_v2_projection_runs r ON r.thread_id=p.thread_id
    WHERE json_extract(p.payload_json,'$.nativeThreadRef.nativeId')=?
      AND json_extract(p.payload_json,'$.nativeThreadRef.driver')='pi'
      AND json_extract(r.payload_json,'$.providerThreadId')=p.provider_thread_id
      AND r.status IN ('starting','running','waiting')
    ORDER BY r.ordinal DESC LIMIT 1`, [sessionFile]);
  if (row) return { turnId: String(row.run_id), chatId: String(row.thread_id) };
}

/** The Pi native thread ID in T3 is the absolute session file path. */
export async function resolveTurnAuthor(sessionFile: string, query: Query): Promise<TurnAuthor | undefined> {
  const run = await activePiRun(sessionFile, query);
  if (run) return resolveRunAuthor(run.turnId, query);
}
