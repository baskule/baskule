import { fakeStorage } from "../support/fake-storage";
import { make as makeSqlClient } from "../../../app/apps/server/src/baskule/workerd/doSqlClient";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { describe, expect, it, vi } from "vitest";
import { PiJobs } from "../../src/agent/pi/extensions/jobs";
import { Computerd } from "../../src/agent/computerd";
import { UsageReporter } from "../../src/agent/usage";
import type { UsagePrices, UsageRecord } from "../../../app/packages/contracts/src/baskule-usage";

const fileOf = (id: string) => `/baskule/spaces/space/userdata/pi/sessions/${id}.jsonl`;

async function setup() {
  const storage = fakeStorage();
  const db = storage.db;
  db.exec(`create table orchestration_v2_projection_runs(run_id text primary key,thread_id text,ordinal integer,status text,payload_json text);
    create table orchestration_v2_projection_messages(message_id text,payload_json text);
    create table orchestration_v2_projection_provider_threads(provider_thread_id text,thread_id text,payload_json text);
    create table orchestration_v2_projection_subagents(child_thread_id text,subagent_id text,run_id text);
    insert into orchestration_v2_projection_runs values('run','chat',1,'running','{"userMessageId":"original","providerThreadId":"provider-thread"}');
    insert into orchestration_v2_projection_messages values('original','{"author":{"id":"alice","name":"Alice"}}');
    insert into orchestration_v2_projection_messages values('later','{"author":{"id":"bob","name":"Bob"}}');`);
  const bindSession = (id: string, chatId: string, providerThreadId: string) =>
    db.prepare("insert into orchestration_v2_projection_provider_threads values(?,?,?)")
      .run(providerThreadId, chatId, JSON.stringify({ nativeThreadRef: { driver: "pi", nativeId: fileOf(id) } }));
  bindSession("session", "chat", "provider-thread");
  // The production bundle exposes this client as unknown across the T3/platform Effect boundary.
  const shared = makeSqlClient({ ...storage, transaction: <T>(fn: () => Promise<T>) => fn() } as never);
  const { client: sql } = await Effect.runPromise(shared as unknown as Effect.Effect<{ client: SqlClient }>);
  const transcripts = new Map<string, string[]>();
  const files = {
    async read(path: string) {
      const lines = transcripts.get(path);
      return lines ? new TextEncoder().encode(lines.join("\n")) : undefined;
    },
    async write() {},
    async append() {},
  };
  const session = (id = "session") => {
    const file = fileOf(id);
    return { id, file, entryCount: (transcripts.get(file)?.length ?? 1) - 1 };
  };
  const assistant = (id: string, sessionId = "session", provider = "custom", model = "test-model") => {
    const file = fileOf(sessionId);
    const transcript = transcripts.get(file) ?? [JSON.stringify({ type: "session", id: sessionId })];
    transcript.push(JSON.stringify({
      type: "message", id, timestamp: "2026-11-29T10:00:00.000Z",
      message: { role: "assistant", provider, model, usage: { input: 10, output: 25, reasoning: 5, cacheRead: 3, cacheWrite: 2 } },
    }));
    transcripts.set(file, transcript);
  };
  const webSearch = () => {
    const file = fileOf("session");
    const transcript = transcripts.get(file) ?? [JSON.stringify({ type: "session", id: "session" })];
    transcript.push(JSON.stringify({
      type: "usage", kind: "web_search", id: "search", timestamp: "2026-11-29T10:00:00.000Z",
      provider: "openai", model: "test-model", usage: { input: 40, output: 10, cacheRead: 0, cacheWrite: 0, webSearchCalls: 2 },
    }));
    transcripts.set(file, transcript);
  };
  const received: UsageRecord[] = [];
  const retry = vi.fn(async () => {});
  const state = { down: false, blocked: false };
  const control = vi.fn(async (path: string, body: unknown) => {
    if (state.down) throw new Error("ControlCell unavailable");
    const { records } = body as { records: UsageRecord[] };
    const accepted = records.map(r => r.messageId);
    if (path.endsWith("check")) return Response.json({
      settings: { enabled: true, rules: [] },
      accepted,
      limits: state.blocked ? [{
        window: "daily", used: { tokens: 42, costUsd: 0.1 }, limit: { tokens: 42 },
        resetsAt: new Date(Date.now() + 86_400_000).toISOString(), blocked: true,
      }] : [],
    });
    received.push(...records);
    return Response.json({ accepted });
  });
  const prices: Record<string, UsagePrices> = { "custom/test-model": { input: 2, output: 4 } };
  const reporter = () => new UsageReporter(sql, "space", prices, { enabled: true, rules: [] }, files, control, retry);
  return { db, sql, bindSession, reporter, session, assistant, webSearch, received, control, state, retry, prices };
}

describe("SpaceCell usage reporter", () => {
  it("includes native search tokens and fees when checking another paid search within the same turn", async () => {
    const h = await setup();
    h.prices["openai/test-model"] = { input: 2, output: 4 };
    const reporter = h.reporter();
    try {
      expect(await reporter.beforeTurn(h.session())).toBeUndefined();
      h.webSearch();
      h.state.blocked = true;
      expect(await reporter.beforeTurn(h.session(), { recheck: true })).toMatchObject({ kind: "usage_limit_reached" });
      const submitted = h.control.mock.calls.at(-1)?.[1];
      expect(submitted).toMatchObject({ records: [{
        userId: "alice", turnId: "run", tokens: { input: 40, output: 10 }, webSearchCalls: 2, costUsd: 0.02012,
      }] });
    } finally { h.db.close(); }
  });

  it("prices each assistant by its model and still records free-model tokens", async () => {
    const h = await setup();
    h.prices["opencode/free"] = { input: 0, output: 0 };
    const u = h.reporter();
    await u.beforeTurn(h.session());
    h.assistant("free-answer", "session", "opencode", "free");
    h.assistant("installation-answer");
    await u.flush();
    expect(h.received).toHaveLength(2);
    expect(h.received[0]).toMatchObject({
      messageId: "pi:session:free-answer", provider: "opencode", model: "free",
      prices: { input: 0, output: 0 }, costUsd: 0,
      tokens: { input: 10, output: 20, reasoning: 5, cacheRead: 3, cacheWrite: 2 },
    });
    expect(h.received[1]).toMatchObject({
      messageId: "pi:session:installation-answer", provider: "custom", model: "test-model",
      prices: { input: 2, output: 4 },
    });
    expect(h.received[1].costUsd).toBeCloseTo(0.00013);
    h.db.close();
  });

  it("keeps the author and price at turn start, retries after restart, and skips inherited history", async () => {
    const h = await setup();
    h.assistant("copied-answer");
    expect(await h.reporter().beforeTurn(h.session())).toBeUndefined();
    h.prices["custom/test-model"] = { input: 100, output: 200 };
    h.assistant("assistant");
    h.state.down = true;
    expect(await h.reporter().flush()).toBe(true);
    expect(h.retry).toHaveBeenCalled();
    h.state.down = false;
    expect(await h.reporter().flush()).toBe(false);
    expect(await h.reporter().flush()).toBe(false);
    expect(h.received).toHaveLength(1);
    expect(h.received[0]).toMatchObject({
      messageId: "pi:session:assistant", userId: "alice", chatId: "chat", turnId: "run",
      prices: { input: 2, output: 4 }, tokens: { reasoning: 5, cacheRead: 3 },
    });
    expect(h.received[0].costUsd).toBeCloseTo(0.00013);
    h.db.close();
  });

  it("attributes a delegated Pi run to the parent run's author", async () => {
    const h = await setup();
    h.db.exec(`update orchestration_v2_projection_runs set status='completed';
      insert into orchestration_v2_projection_messages values('delegated-message','{}');
      insert into orchestration_v2_projection_runs values('child-run','child-chat',1,'running','{"userMessageId":"delegated-message","providerThreadId":"child-provider","delegatedTaskId":"task"}');
      insert into orchestration_v2_projection_subagents values('child-chat','task','run');`);
    h.bindSession("child", "child-chat", "child-provider");
    const u = h.reporter();
    await u.beforeTurn(h.session("child"));
    h.assistant("child-answer", "child");
    await u.flush();
    expect(h.received).toHaveLength(1);
    expect(h.received[0]).toMatchObject({ userId: "alice", chatId: "child-chat", turnId: "child-run" });
    h.db.close();
  });

  it("keeps a recovery alarm before a long turn produces a usage record", async () => {
    const h = await setup(), u = h.reporter();
    await u.beforeTurn(h.session());
    h.retry.mockClear();
    expect(await u.flush()).toBe(false);
    expect(h.retry).toHaveBeenCalledTimes(1);
    h.db.close();
  });

  it("blocks before starting and never checks an active run again", async () => {
    const h = await setup(), u = h.reporter();
    h.state.blocked = true;
    expect(await u.beforeTurn(h.session())).toMatchObject({
      kind: "usage_limit_reached", message: expect.stringContaining("resets at"), status: { blocked: true },
    });
    expect(h.db.prepare("select * from baskule_usage_context").all()).toHaveLength(0);
    h.state.blocked = false;
    u.invalidate({ enabled: false, rules: [] });
    expect(await u.beforeTurn(h.session())).toBeUndefined();
    const calls = h.control.mock.calls.length;
    h.state.blocked = true;
    expect(await u.beforeTurn(h.session())).toBeUndefined();
    expect(h.control).toHaveBeenCalledTimes(calls);
    h.db.close();
  });

  it("does not let an in-flight answer restore a cache invalidated by an admin change", async () => {
    const h = await setup(), u = h.reporter();
    h.control.mockImplementationOnce(async () => {
      h.state.blocked = true;
      u.invalidate({ enabled: true, rules: [{ window: "daily", tokens: 0 }] });
      return Response.json({ settings: { enabled: false, rules: [] }, limits: [], accepted: [] });
    });
    expect(await u.beforeTurn(h.session())).toMatchObject({ kind: "usage_limit_reached" });
    h.db.close();
  });

  it("checks starting runs and ignores another member's queued run", async () => {
    const h = await setup(), u = h.reporter();
    h.db.exec(`update orchestration_v2_projection_runs set status='starting';
      insert into orchestration_v2_projection_runs values('queued-run','chat',2,'queued','{"userMessageId":"later","providerThreadId":"provider-thread"}');`);
    await u.beforeTurn(h.session());
    h.assistant("command-answer");
    await u.flush();
    expect(h.received[0]).toMatchObject({ userId: "alice", turnId: "run" });
    h.db.close();
  });

  it("fails closed when enabled limits cannot be checked", async () => {
    const h = await setup(), u = h.reporter();
    h.state.down = true;
    expect(await u.beforeTurn(h.session())).toMatchObject({ kind: "usage_check_unavailable" });
    u.invalidate({ enabled: false, rules: [] });
    expect(await u.beforeTurn(h.session())).toBeUndefined();
    h.db.close();
  });
});

describe("Pi job delivery", () => {
  it("never polls or wakes a job whose launch failed", async () => {
    const h = await setup();
    const { jobs, run, pending } = jobHarness(h.sql);
    run.mockResolvedValueOnce({ code: 1, stdout: "", stderr: "background launch failed" });
    try {
      await expect(jobs.start({ sessionFile: fileOf("session"), cwd: "/sandbox/space", command: "test" }))
        .rejects.toThrow("background launch failed");
      expect([...pending.values()]).toEqual([]);
      const wake = vi.fn(async () => {});
      await jobs.poll(wake);
      expect(wake).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledOnce();
    } finally { h.db.close(); }
  });

  it("retires delivered jobs from polling while preserving their output and retrying failed wakes", async () => {
    const h = await setup();
    const { jobs, run, pending } = jobHarness(h.sql);
    try {
      const { id } = await jobs.start({ sessionFile: fileOf("session"), cwd: "/sandbox/space", command: "test" });
      run.mockResolvedValueOnce({ code: 0, stdout: "0", stderr: "" });
      const wake = vi.fn(async () => {}).mockRejectedValueOnce(new Error("wake failed"));
      await expect(jobs.poll(wake)).rejects.toThrow("wake failed");
      await jobs.poll(wake);
      expect(wake).toHaveBeenCalledTimes(2);
      expect([...pending.keys()].filter(key => key.startsWith("baskule:pi-job:"))).toEqual([]);
      expect(await jobs.output(fileOf("session"), id)).toMatchObject({ status: "completed", exitCode: 0 });
      await jobs.poll(wake);
      expect(wake).toHaveBeenCalledTimes(2);
    } finally { h.db.close(); }
  });
});

function jobHarness(sql: SqlClient) {
  const computer = new Computerd("", "", "space");
  const run = vi.spyOn(computer, "run").mockResolvedValue({ code: 0, stdout: "", stderr: "" });
  const data = new Map<string, unknown>();
  const storage = {
    get: async (key: string) => data.get(key),
    put: async (key: string, value: unknown) => { data.set(key, value); },
    delete: async (key: string) => { return data.delete(key); },
    async list({ prefix }: { prefix: string }) {
      return new Map([...data].filter(([key]) => key.startsWith(prefix)));
    },
  } as never;
  return { jobs: new PiJobs(storage, sql, computer, async () => {}), run, get pending() { return data; } };
}
