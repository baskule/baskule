import { Effect, Scheduler } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import type { UsageLimitSettings, UsagePrices, UsageRecord, UsageTokens, UsageWindowStatus } from "../../../app/packages/contracts/src/baskule-usage";
import type { Usage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { activePiRun, authorQuery, resolveRunAuthor } from "./turn-author";
import type { PiSessionFiles } from "./pi/session-files";
import { totalTokens, usageCost } from "../control/usage-windows";

type Row = Record<string, unknown>;
interface TurnUsageContext {
  userId: string;
  chatId: string;
  turnId: string;
  modelPrices: Record<string, UsagePrices>;
  sessionFile: string;
}
export interface PiUsageSession {
  id: string;
  file: string;
  entryCount: number;
}

type TurnRefusal =
  | { kind: "usage_limit_reached"; message: string; status: UsageWindowStatus }
  | { kind: "usage_check_unavailable"; message: string };

export class UsageReporter {
  private ready: Promise<void> | undefined;
  private capturing: Promise<void> | undefined;
  private flushing: Promise<boolean> | undefined;
  private cache = new Map<string, { until: number; limits: UsageWindowStatus[] }>();
  private settingsUntil = 0;
  private settingsVersion = 0;
  constructor(private sql: SqlClient, private spaceId: string, private modelPrices: Record<string, UsagePrices>,
    private settings: UsageLimitSettings, private files: PiSessionFiles,
    private control: (path: string, body: unknown) => Promise<Response>,
    private retry: () => Promise<void>) {}
  private all(q: string, ...p: (string | number | null)[]): Promise<readonly Row[]> { return Effect.runPromise(this.sql.unsafe<Row>(q, p), { scheduler: new Scheduler.MixedScheduler("sync") }); }
  private init() {
    return this.ready ??= (async () => {
      await this.all(`create table if not exists baskule_usage_context (
        prompt_id text primary key, session_id text not null, min_seq integer not null, started_at integer not null, context text not null)`);
      await this.all("create index if not exists baskule_usage_context_session_idx on baskule_usage_context(session_id,min_seq)");
      // A null payload is a receipt. Keep it while the source message exists so a scan cannot re-enqueue it.
      await this.all("create table if not exists baskule_usage_outbox(message_id text primary key, record text)");
    })();
  }
  invalidate(settings?: UsageLimitSettings) {
    this.settingsVersion++;
    if (settings) this.settings = settings;
    this.settingsUntil = 0;
    this.cache.clear();
  }
  async beforeTurn(session: PiUsageSession, options?: { recheck: boolean }): Promise<TurnRefusal | undefined> {
    const query = authorQuery(this.sql);
    const run = await activePiRun(session.file, query);
    if (!run) return;
    const author = await resolveRunAuthor(run.turnId, query);
    if (!author) throw new Error("Turn author missing; cannot check usage limits.");
    await this.init();
    const promptId = `pi:${session.id}:${run.turnId}`;
    const existing = await this.all("select 1 from baskule_usage_context where prompt_id=?", promptId);
    if (existing.length && !options?.recheck) return;
    await this.capture();
    const now = Date.now();
    let cached = this.cache.get(author.id);
    if (!cached || cached.until <= now || this.settingsUntil <= now) {
      try {
        // Include outstanding records in the check, so a quick next turn sees its predecessor even before flush.
        // Ingestion and receipts are idempotent, including a concurrent background flush.
        let records: UsageRecord[];
        do {
          records = await this.pending();
          const version = this.settingsVersion;
          const response = await this.control("/_baskule/usage/check", { spaceId: this.spaceId, userId: author.id, records });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const { limits, settings, accepted } = await response.json() as { limits: UsageWindowStatus[]; settings: UsageLimitSettings; accepted: string[] };
          if (version !== this.settingsVersion) return this.beforeTurn(session, options);
          this.settings = settings;
          for (const id of accepted) await this.all("update baskule_usage_outbox set record=null where message_id=?", id);
          cached = { until: Math.min(now + 5_000, ...limits.map(s => Date.parse(s.resetsAt))), limits };
          this.settingsUntil = now + 5_000;
          this.cache.set(author.id, cached);
        } while (records.length === 100);
      } catch {
        if (this.settings.enabled) return { kind: "usage_check_unavailable", message: "Usage limits could not be checked. Please try again." };
        cached = { until: now, limits: [] };
      }
    }
    const blocked = cached.limits.find(s => s.blocked && Date.parse(s.resetsAt) > now);
    if (blocked) return {
      kind: "usage_limit_reached",
      status: blocked,
      message: `Your ${blocked.window} usage limit has been reached. It resets at ${blocked.resetsAt}.`,
    };
    if (existing.length) return;
    const context: TurnUsageContext = { ...run, userId: author.id, modelPrices: this.modelPrices, sessionFile: session.file };
    await this.retry();
    await this.all("insert into baskule_usage_context(prompt_id,session_id,min_seq,started_at,context) values(?,?,?,?,?) on conflict do nothing",
      promptId, session.id, session.entryCount + 1, now, JSON.stringify(context));
  }

  private async enqueue(sessionId: string, entry: {
    id: string;
    timestamp: string;
    provider: string;
    model: string;
    usage: Usage;
  }, context: TurnUsageContext) {
    const { usage } = entry;
    const reasoning = Math.min(usage.output, usage.reasoning ?? 0);
    const tokens: UsageTokens = {
      input: usage.input, output: usage.output - reasoning, reasoning,
      cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
    };
    const webSearchCalls = "webSearchCalls" in usage && typeof usage.webSearchCalls === "number"
      ? usage.webSearchCalls : 0;
    if (!totalTokens(tokens) && !webSearchCalls) return;
    const prices = context.modelPrices[`${entry.provider}/${entry.model}`];
    if (!prices) return;
    const record: UsageRecord = {
      userId: context.userId, chatId: context.chatId, turnId: context.turnId,
      messageId: `pi:${sessionId}:${entry.id}`, spaceId: this.spaceId,
      provider: entry.provider, model: entry.model, occurredAt: entry.timestamp,
      tokens, prices, ...(webSearchCalls ? { webSearchCalls } : {}), costUsd: usageCost(tokens, prices, webSearchCalls),
    };
    const inserted = await this.all(
      "insert into baskule_usage_outbox(message_id,record) values(?,?) on conflict do nothing returning message_id",
      record.messageId, JSON.stringify(record),
    );
    if (inserted.length) this.cache.delete(context.userId);
  }

  async capture(settledSessionId?: string): Promise<void> {
    while (this.capturing) {
      await this.capturing;
      if (!settledSessionId) return;
    }
    this.capturing = (async () => {
      await this.init();
      const rows = await this.all(`select prompt_id,session_id,min_seq,context from baskule_usage_context
        where json_extract(context,'$.sessionFile') is not null
          and json_extract(context,'$.settled') is null order by session_id,min_seq,started_at`);
      const sessions = new Map<string, Row[]>();
      for (const row of rows) {
        const id = String(row.session_id);
        const entries = sessions.get(id);
        if (entries) entries.push(row);
        else sessions.set(id, [row]);
      }
      for (const [sessionId, contexts] of sessions) {
        const turns = contexts.map(row => ({
          promptId: String(row.prompt_id),
          seq: Number(row.min_seq),
          context: JSON.parse(String(row.context)) as TurnUsageContext & { capturedThrough?: number },
        }));
        const first = turns[0];
        if (!first) continue;
        const bytes = await this.files.read(first.context.sessionFile);
        if (!bytes) continue;
        const [headerLine, ...lines] = new TextDecoder().decode(bytes).trimEnd().split("\n");
        if (!headerLine || JSON.parse(headerLine).id !== sessionId) continue;
        for (const [index, { promptId, seq, context }] of turns.entries()) {
          const next = turns[index + 1];
          const through = Math.min(lines.length, (next?.seq ?? Infinity) - 1);
          for (let i = Math.max(seq, (context.capturedThrough ?? 0) + 1); i <= through; i++) {
            const entry = JSON.parse(lines[i - 1]!) as SessionEntry;
            if (entry.type === "message" && entry.message.role === "assistant") {
              const { provider, model, usage } = entry.message;
              await this.enqueue(sessionId, { id: entry.id, timestamp: entry.timestamp, provider, model, usage }, context);
            } else if (entry.type === "usage") {
              await this.enqueue(sessionId, entry, context);
            } else if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) {
              // Pi stores summary usage without model attribution. This installation exposes one model.
              const [modelKey] = Object.keys(context.modelPrices);
              const split = modelKey?.indexOf("/") ?? -1;
              if (modelKey && split > 0) {
                await this.enqueue(sessionId, {
                  id: entry.id, timestamp: entry.timestamp, usage: entry.usage,
                  provider: modelKey.slice(0, split), model: modelKey.slice(split + 1),
                }, context);
              }
            }
          }
          const settled = next !== undefined || sessionId === settledSessionId;
          if (settled || through > (context.capturedThrough ?? 0)) {
            await this.all("update baskule_usage_context set context=? where prompt_id=?",
              JSON.stringify({ ...context, capturedThrough: through, ...(settled ? { settled } : {}) }), promptId);
          }
        }
      }
    })().finally(() => { this.capturing = undefined; });
    return this.capturing;
  }

  private async pending(): Promise<UsageRecord[]> {
    return (await this.all("select record from baskule_usage_outbox where record is not null limit 100")).map(r => JSON.parse(String(r.record)));
  }
  private async hasUnsettledTurn() {
    const contexts = await this.all(`select 1 from baskule_usage_context
      where json_extract(context,'$.sessionFile') is not null and json_extract(context,'$.settled') is null limit 1`);
    if (!contexts.length) return false;
    return (await this.all(`select 1 from baskule_usage_context c
      join orchestration_v2_projection_runs r on r.run_id=json_extract(c.context,'$.turnId')
      where json_extract(c.context,'$.sessionFile') is not null and json_extract(c.context,'$.settled') is null
        and r.status in ('starting','running','waiting') limit 1`)).length > 0;
  }

  flush(): Promise<boolean> {
    if (this.flushing) return this.flushing;
    this.flushing = (async () => {
      await this.capture();
      const records = await this.pending();
      if (!records.length) {
        if (await this.hasUnsettledTurn()) await this.retry();
        return false;
      }
      try {
        const response = await this.control("/_baskule/usage", { spaceId: this.spaceId, records });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const { accepted } = await response.json() as { accepted: string[] };
        const sent = new Set(records.map(r => r.messageId));
        for (const id of accepted) if (sent.has(id)) await this.all("update baskule_usage_outbox set record=null where message_id=?", id);
      } catch { /* Durable outbox is retried by the usage alarm. */ }
      const pending = (await this.pending()).length > 0;
      if (pending || await this.hasUnsettledTurn()) await this.retry();
      return pending;
    })().finally(() => { this.flushing = undefined; });
    return this.flushing;
  }
}
