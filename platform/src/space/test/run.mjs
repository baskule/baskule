#!/usr/bin/env node
// SpaceCell cell-level test runner. One command:
//   node src/space/test/run.mjs [--sync] [--keep] [--only a,b] [--skip-schedule]
// It starts the fake LLM (the platform's, :47551), a fake computerd (:47552) and workerd on the test
// harness (:47550, clean state), then drives spaces the way the Worker and the web client do.
// --sync rebuilds the T3 bundle first.
// Everything it started is stopped at the end, unless --keep.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient, identityHeader, waitFor } from "./rpc-client.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLATFORM = resolve(HERE, "../../..");
const ROOT = resolve(PLATFORM, "..");
const RUN = join(HERE, ".run");
const PORT = 47550;
const LLM_PORT = 47551;
const COMPUTERD_PORT = 47552;
const BASE = `http://127.0.0.1:${PORT}`;
const WORKERD = join(ROOT, "scripts/workerd.sh");
const args = process.argv.slice(2);
const only = args.includes("--only") ? new Set(args[args.indexOf("--only") + 1].split(",")) : null;

const alice = { userId: "u-alice", name: "Alice", email: "alice@example.test", role: "member", sessionId: "ba-alice-1", spaceRole: "owner" };
const bob = { userId: "u-bob", name: "Bob", email: "bob@example.test", role: "member", sessionId: "ba-bob-1", spaceRole: "member" };
const MODEL = { instanceId: "pi", model: "mistral/fake-model" };

const procs = {};
const results = [];
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

function start(name, cmd, argv, opts = {}) {
  const out = openSync(join(RUN, `${name}.log`), "a");
  const child = spawn(cmd, argv, { stdio: ["ignore", out, out], detached: true, ...opts });
  procs[name] = child;
  return child;
}
async function stop(name) {
  const child = procs[name];
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((r) => child.once("exit", r));
  try { process.kill(-child.pid, "SIGTERM"); } catch {}
  await Promise.race([exited, sleep(45_000)]);
  if (child.exitCode === null) try { process.kill(-child.pid, "SIGKILL"); } catch {}
  delete procs[name];
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startWorkerd({ clean }) {
  const app = join(RUN, "app");
  const directory = join(app, "state");
  if (clean) rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  const vars = JSON.parse(readFileSync(join(HERE, "harness/vars.json"), "utf8"));
  start("workerd", WORKERD, ["serve", "--experimental", "config.capnp",
    "--socket-addr", `http=127.0.0.1:${PORT}`, "--directory-path", `do-storage=${directory}`],
    { cwd: app, env: { ...process.env, ...vars } });
  await waitFor("workerd ready", async () => {
    if (procs.workerd.exitCode !== null) throw new Error(`workerd exited: ${procs.workerd.exitCode}`);
    const response = await fetch(BASE).catch(() => null);
    await response?.body?.cancel();
    return response?.ok;
  }, 30_000);
}

async function check(name, fn) {
  if (only && !only.has(name)) return;
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, ms: Date.now() - t0, detail });
    log(`PASS ${name} (${Date.now() - t0} ms)${detail ? ` — ${detail}` : ""}`);
  } catch (e) {
    appendFileSync(join(RUN, "failures.ndjson"), JSON.stringify({ name, error: String(e?.stack ?? e) }) + "\n");
    results.push({ name, ok: false, ms: Date.now() - t0, detail: String(e?.stack ?? e) });
    log(`FAIL ${name}: ${String(e?.stack ?? e).slice(0, 1500)}`);
  }
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const http = (path, init = {}) => fetch(`${BASE}${path}`, init);
const as = (identity) => ({ "x-baskule-identity": identityHeader(identity) });
const failureText = (exit) => JSON.stringify(exit);

/** Shell state from a subscribeShell stream: threads by id, kept current. */
function watchShell(client) {
  const shell = { threads: new Map(), projects: new Map(), events: 0, ready: false };
  // Frames: {kind: "snapshot", snapshot: {threads}} then {kind: "thread.updated", location, thread}, …
  client.stream("orchestration.subscribeShell", {}, (v) => {
    shell.events++;
    if (v.kind === "snapshot") {
      for (const t of v.snapshot?.threads ?? []) shell.threads.set(t.id, t);
      for (const p of v.snapshot?.projects ?? []) shell.projects.set(p.id, p);
      shell.ready = true;
    }
    else if (v.project?.id) shell.projects.set(v.project.id, v.project);
    else if (v.thread?.id) {
      if (v.location === "active") shell.threads.set(v.thread.id, v.thread);
      else shell.threads.delete(v.thread.id);
    } else if (v.kind?.startsWith?.("thread") && v.threadId) shell.threads.delete(v.threadId);
  });
  return shell;
}

/** Thread state from subscribeThread: assistant text updates, messages, run status. */
function watchThread(client, threadId) {
  const state = { messages: new Map(), assistantUpdates: 0, runs: new Map(), events: [], frames: [] };
  const apply = (projection) => {
    for (const m of projection?.messages ?? []) state.messages.set(m.id, m);
    for (const r of projection?.runs ?? []) state.runs.set(r.id, r);
  };
  const stop = client.stream("orchestration.subscribeThread", { threadId }, (v) => {
    state.frames.push(v);
    if (v.projection) apply(v.projection);
    if (v.snapshot) apply(v.snapshot.projection ?? v.snapshot);
    const e = v.event;
    if (!e) return;
    state.events.push(e.type);
    if (e.type === "message.updated") {
      state.messages.set(e.payload.id, e.payload);
      if (e.payload.role === "assistant") state.assistantUpdates++;
    }
    if (e.type === "run.updated" || e.type === "run.created") state.runs.set(e.payload.id, e.payload);
  });
  state.stop = stop;
  state.assistantText = () => [...state.messages.values()].filter((m) => m.role === "assistant").map((m) => m.text).join("");
  state.userMessages = () => [...state.messages.values()].filter((m) => m.role === "user");
  state.settled = () => state.runs.size > 0 && [...state.runs.values()].every((r) => ["completed", "failed", "cancelled", "interrupted"].includes(r.status));
  return state;
}

async function launch(client, projectId, text, title = "Test chat", modelSelection = MODEL, runtimeMode = "full-access") {
  const launched = await client.ok("orchestration.launchThread", {
    commandId: crypto.randomUUID(),
    projectId,
    title,
    modelSelection,
    runtimeMode,
    interactionMode: "default",
    workspaceStrategy: { type: "root" },
    initialMessage: { text, attachments: [], author: { id: "forged", name: "Mallory" } },
  });
  return launched.threadId;
}

const dispatch = (client, command) => client.ok("orchestration.dispatchCommand", { commandId: crypto.randomUUID(), ...command });

async function main() {
  mkdirSync(RUN, { recursive: true });
  if (args.includes("--sync") || process.env.BASKULE_MINIFY === "1") {
    const r = spawnSync(join(HERE, "../sync-bundle.sh"), process.env.BASKULE_MINIFY === "1" ? ["--minify"] : [], { stdio: "inherit" });
    if (r.status !== 0) throw new Error("sync-bundle failed");
  }
  if (!existsSync(join(HERE, "../t3/space-cell.js"))) throw new Error("SpaceCell is not prepared. Run scripts/worktree runtime from the repository root (or pass --sync).");
  rmSync(join(RUN, "computers"), { recursive: true, force: true });
  for (const f of ["workerd", "fake-llm", "computerd"]) rmSync(join(RUN, `${f}.log`), { force: true });
  const built = spawnSync(join(HERE, "devstack.sh"), ["build"], { stdio: "inherit" });
  if (built.status !== 0) throw new Error("space harness build failed");
  start("fake-llm", process.execPath, [join(PLATFORM, "dev/fake-llm/server.mjs"), "--port", String(LLM_PORT)]);
  start("computerd", process.execPath, [join(HERE, "fake-computerd.mjs"), "--port", String(COMPUTERD_PORT), "--root", join(RUN, "computers")]);
  await startWorkerd({ clean: true });
  log("stack up");

  let alicePrimary;
  let projectId;
  let firstThreadId;
  async function seedPrimary() {
    if (firstThreadId) return;
    alicePrimary = await RpcClient.open(BASE, "sp1", alice);
    projectId = (await alicePrimary.ok("projects.ensureScratch", {})).projectId;
    firstThreadId = await launch(alicePrimary, projectId, "Remember PELICAN-42 [[fake:text word fixture]]", "Fixture chat");
    const thread = watchThread(alicePrimary, firstThreadId);
    await waitFor("fixture chat ready", () => thread.settled(), 60_000);
    await dispatch(alicePrimary, { type: "thread.metadata.update", threadId: firstThreadId, title: "Renamed pelican" });
    await waitFor("fixture rename ready", async () => {
      const projection = await alicePrimary.ok("orchestration.getThreadProjection", { threadId: firstThreadId });
      return (projection.thread ?? projection.projection?.thread)?.title === "Renamed pelican";
    }, 10_000);
    thread.stop();
  }

  await check("space-isolation-after-disposal", async () => {
    const ids = ["dispose-alice", "dispose-bob"];
    const identities = [alice, bob];
    const clients = await Promise.all(ids.map((id, i) => RpcClient.open(BASE, id, identities[i])));
    const replies = ["orchid-one", "maple-two"];
    try {
      const projects = await Promise.all(clients.map(client => client.ok("projects.ensureScratch", {})));
      const threads = await Promise.all(clients.map((client, i) =>
        launch(client, projects[i].projectId, `[[fake:text ${replies[i]}]]`, replies[i])));
      const turns = clients.map((client, i) => watchThread(client, threads[i]));
      await waitFor("both Pi turns to finish", () => turns.every(turn => turn.settled()), 45_000);
      for (let i = 0; i < clients.length; i++) {
        const projection = await clients[i].ok("orchestration.getThreadProjection", { threadId: threads[i] });
        assert(JSON.stringify(projection).includes(replies[i]), "wrong reply in its own space");
      }
      turns[0].stop();
      clients[0].close();
      await clients[0].closed;
      const boots = id => readFileSync(join(RUN, "workerd.log"), "utf8").split("\n")
        .filter(line => line.includes('"event":"space.booted"') && line.includes(`"spaceId":"${id}"`)).length;
      const before = ids.map(boots);
      assert(before.every(count => count === 1), "expected one boot per space");
      const readThread = async () => {
        const started = performance.now();
        const response = await http(`/s/${ids[0]}/api/orchestration/threads/${threads[0]}`, {
          headers: { ...as(alice), "x-t3-orchestration-protocol": "2" },
        });
        assert(response.ok && (await response.text()).includes(replies[0]), "persisted reply unavailable");
        return Math.round(performance.now() - started);
      };
      const warmMs = await readThread();
      const stopped = await http(`/control/${ids[0]}/_baskule/stop`, { method: "POST" });
      assert(stopped.ok, `stop failed: ${stopped.status} ${await stopped.text()}`);
      const status = await (await http(`/control/${ids[0]}/_baskule/status`)).json();
      assert(status.awake === false && status.sockets === 0, `stop left a live runtime: ${JSON.stringify(status)}`);
      const coldMs = await readThread();
      const cold = await RpcClient.open(BASE, ids[0], alice);
      try {
        for (const [i, client] of [cold, clients[1]].entries()) {
          const own = await client.ok("orchestration.getThreadProjection", { threadId: threads[i] });
          assert(JSON.stringify(own).includes(replies[i]), "reply did not survive disposal");
          const shell = watchShell(client);
          await waitFor("shell snapshot", () => shell.ready);
          assert(shell.threads.has(threads[i]) && !shell.threads.has(threads[1 - i]), "cross-space thread state");
        }
        assert(boots(ids[0]) === before[0] + 1, "disposed space did not boot again");
        assert(boots(ids[1]) === before[1], "the other space rebooted");
        log(`HTTP thread read: ${warmMs} ms warm, ${coldMs} ms after disposal`);
      } finally { cold.close(); }
    } finally { for (const client of clients) client.close(); }
    return "both Pi replies persisted, and only the disposed runtime booted again";
  });

  await check("disconnected-run-outlives-native-idle-delay", async () => {
    const id = "disconnected-run";
    const client = await RpcClient.open(BASE, id, alice);
    let threadId;
    try {
      const { projectId } = await client.ok("projects.ensureScratch", {});
      threadId = await launch(client, projectId, "[[fake:long 22]] [[fake:delay 750]]");
      const turn = watchThread(client, threadId);
      await waitFor("fake reply starts streaming", () => turn.assistantText().includes("word1"));
    } finally {
      client.close();
      await client.closed;
    }
    const started = Date.now();
    const status = async () => (await http(`/control/${id}/_baskule/status`)).json();
    const disconnected = await status();
    assert(disconnected.sockets === 0 && disconnected.activeRuns === 1, JSON.stringify(disconnected));
    await waitFor("disconnected run settles", async () => (await status()).activeRuns === 0, 40_000, 12_000);
    const reconnect = await RpcClient.open(BASE, id, alice);
    try {
      const turn = watchThread(reconnect, threadId);
      await waitFor("completed reply after reconnect", () => turn.settled());
      assert([...turn.runs.values()].some(run => run.status === "completed"), "turn did not complete");
      assert(/word22$/.test(turn.assistantText()), `truncated reply: ${turn.assistantText()}`);
    } finally { reconnect.close(); }
    const elapsed = Date.now() - started;
    assert(elapsed > 10_000, `disconnected window only ${elapsed} ms`);
    return `complete reply after ${elapsed} ms without a WebSocket`;
  });

  await check("identity-required", async () => {
    const none = await (await http("/s/sp1/api/auth/session")).json();
    assert(none.authenticated === false, `no identity → ${JSON.stringify(none)}`);
    const forged = await (await http("/s/sp1/api/auth/session", { headers: { "x-baskule-identity": "e30" } })).json();
    assert(forged.authenticated === false, "a malformed identity must not authenticate");
    const ok = await (await http("/s/sp1/api/auth/session", { headers: as(alice) })).json();
    assert(ok.authenticated === true, "a forwarded identity authenticates");
    await RpcClient.open(BASE, "sp1", null).then(
      (c) => { c.close(); throw new Error("WebSocket without identity was accepted"); },
      () => undefined,
    );
    await RpcClient.open(BASE, "sp1", "not-base64-json!").then(
      (c) => { c.close(); throw new Error("WebSocket with a forged identity was accepted"); },
      () => undefined,
    );
    const ticketRes = await http("/s/sp1/api/auth/websocket-ticket", { method: "POST", headers: as(alice) });
    const { ticket } = await ticketRes.json();
    await RpcClient.open(BASE, "sp1", bob, `&wsTicket=${encodeURIComponent(ticket)}`).then(
      (c) => { c.close(); throw new Error("Alice's ticket worked with Bob's identity"); },
      () => undefined,
    );
    const withTicket = await RpcClient.open(BASE, "sp1", alice, `&wsTicket=${encodeURIComponent(ticket)}`);
    withTicket.close();
    return "missing/forged identity refused; tickets bound to their identity";
  });

  await check("route-allowlist", async () => {
    for (const [method, path] of [["POST", "/oauth/token"], ["POST", "/api/auth/browser-session"], ["GET", "/api/auth/pairing-links"], ["GET", "/api/connect/link-state"], ["GET", "/"], ["GET", "/api/pull-requests/diff"]]) {
      const r = await http(`/s/sp1${path}`, { method, headers: as(alice) });
      const body = await r.text();
      assert(r.status === 404 && body.includes("unsupported in Baskule"), `${method} ${path} → ${r.status} ${body.slice(0, 2000)}`);
    }
    const env = await http("/s/sp1/.well-known/t3/environment", { headers: as(alice) });
    assert(env.ok, `descriptor ${env.status}`);
    return "pairing/oauth/connect/static refused; descriptor served";
  });

  await check("usage-and-limits", async () => {
    const author = { ...alice, userId: "u-usage-alice", sessionId: "usage-alice" };
    const other = { ...bob, userId: "u-usage-bob", sessionId: "usage-bob" };
    const c = await RpcClient.open(BASE, "spusage", author);
    const b = await RpcClient.open(BASE, "spusage", other);
    const ownUsage = async () => (await http(`/_test/usage?userId=${author.userId}`)).json();
    const limits = (settings) => http("/_test/usage/limits", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(settings) });
    let thread;
    try {
      const pid = (await c.ok("projects.ensureScratch", {})).projectId;
      const tid = await launch(c, pid, "First billed answer [[fake:text recorded]]", "Usage");
      thread = watchThread(c, tid);
      await waitFor("first turn completed", () => thread.settled(), 60_000);
      assert(thread.assistantText().includes("recorded"), `first answer failed: ${JSON.stringify(thread.frames).slice(-6000)}`);
      await waitFor("usage arrives in ControlCell", async () => (await ownUsage()).daily.at(-1).turns > 0, 20_000);
      const before = await ownUsage();
      assert(before.totals.today.tokens > 0, `a usage record needs model-reported tokens: ${JSON.stringify(before.daily.at(-1))}`);
      assert(before.daily.at(-1).turns === 1, `one turn: ${JSON.stringify(before.daily.at(-1))}`);
      const saved = await limits({ enabled: true, rules: [{ window: "daily", tokens: before.totals.today.tokens }] });
      assert(saved.ok, `limit save ${saved.status}`);
      await dispatch(c, { type: "message.dispatch", createdBy: "user", creationSource: "web", threadId: tid, messageId: `message:usage:${crypto.randomUUID()}`, text: "This must be refused", attachments: [], dispatchMode: { type: "queue_after_active" } });
      await waitFor("next turn refused", () => [...thread.runs.values()].some(r => r.status === "failed"), 30_000);
      await waitFor("readable typed usage error", () => JSON.stringify(thread.frames).includes("usage_limit_reached"), 10_000);
      const errors = JSON.stringify(thread.frames);
      assert(errors.includes("usageWindowStatus") && errors.includes("resetsAt") && errors.includes("usage limit has been reached"), `limit error lost its details: ${errors.slice(-2500)}`);
      assert((await ownUsage()).totals.today.tokens === before.totals.today.tokens, "refused turn consumed tokens");
      const otherTid = await launch(b, pid, "Bob is under his own limit [[fake:text allowed]]", "Other author");
      const otherThread = watchThread(b, otherTid);
      try { await waitFor("other author answer", () => otherThread.assistantText().includes("allowed"), 60_000); }
      finally { otherThread.stop(); }
      return "completed turn recorded once for its author; next turn refused with typed readable error; another member can run";
    } finally {
      await limits({ enabled: false, rules: [] });
      thread?.stop(); c.close(); b.close();
    }
  });

  await check("rpc-allowlist", async () => {
    await seedPrimary();
    const c = alicePrimary;
    const terminal = await c.call("terminal.open", { threadId: firstThreadId, terminalId: "t1", cwd: "/sandbox", cols: 80, rows: 24 });
    assert(terminal._tag === "Failure" && failureText(terminal).includes("unsupported in Baskule"), `terminal.open → ${failureText(terminal).slice(0, 300)}`);
    const settings = await c.call("server.updateSettings", { patch: {} });
    assert(settings._tag === "Failure" && failureText(settings).includes("unsupported in Baskule"), "server.updateSettings must be refused (installation-managed)");
    const settle = await c.call("orchestration.dispatchCommand", { type: "thread.settle", commandId: crypto.randomUUID(), threadId: firstThreadId });
    assert(settle._tag === "Failure" && failureText(settle).includes("unsupported in Baskule"), `thread.settle → ${failureText(settle).slice(0, 300)}`);
    const settingsRead = await c.ok("server.getConfig", {});
    const config = JSON.stringify(settingsRead);
    assert(config.includes('"threadSettlement":false') && config.includes('"threadPinReorder":true'), `capabilities: settlement must be off, pin reorder on`);
    assert(settingsRead.environment.capabilities.threadProjectFromScratch === false, "hosted mobile must hide Turn into project");
    assert(settingsRead.environment.capabilities.threadWorkspaceMoves === false, "hosted clients must hide Move workspace");
    const instance = settingsRead.settings.providerInstances.pi;
    assert(instance?.driver === "pi" && instance.enabled, `managed Pi instance missing: ${JSON.stringify(instance ?? settingsRead).slice(0, 300)}`);
    return "terminal, settings writes and settle refused; settlement advertised off";
  });

  await check("upstream-0.1.6", async () => {
    await seedPrimary();
    const c = alicePrimary;
    const config = await c.ok("server.getConfig", {});
    assert(config.environment.capabilities.sideChats === true, "side chats must be advertised");
    assert(config.environment.capabilities.projectOrganization === true, "project organization must be advertised");
    const shell = watchShell(c);
    await waitFor("project snapshot", () => shell.ready, 10_000);
    const project = () => shell.projects.get(projectId);
    for (const patch of [{ pinned: true }, { archived: true }, { archived: false }, { pinned: false }]) {
      await c.ok("projects.mutate", { type: "project.update", commandId: crypto.randomUUID(), projectId, ...patch });
      await waitFor("project organization persisted", async () => {
        const value = await project();
        return Object.entries(patch).every(([key, enabled]) => key === "pinned" ? (value.pinnedAt !== null) === enabled : (value.archivedAt !== null) === enabled);
      }, 10_000);
    }
    const targetThreadId = `thread:side:${crypto.randomUUID()}`;
    await dispatch(c, { type: "thread.fork", sourceThreadId: firstThreadId, targetThreadId, sourcePoint: { type: "latest_stable" }, sideChat: true, title: "Cell side chat", createdBy: "user", creationSource: "web" });
    await waitFor("side chat projection", async () => {
      const projection = await c.ok("orchestration.getThreadProjection", { threadId: targetThreadId });
      return projection.thread.lineage.sideChat === true;
    }, 30_000);
    const side = watchThread(c, targetThreadId);
    await dispatch(c, { type: "message.dispatch", createdBy: "user", creationSource: "web", threadId: targetThreadId, messageId: `message:side:${crypto.randomUUID()}`, text: "Side chat [[fake:text side chat works]]", attachments: [], dispatchMode: { type: "queue_after_active" } });
    await waitFor("side chat answer", () => side.settled() && side.assistantText().includes("side chat works"), 60_000);
    side.stop();
    const tid = await launch(c, projectId, "Long reply [[fake:long 2000]] [[fake:delay 50]]", "Stop fixture");
    const running = watchThread(c, tid);
    await waitFor("streaming before Stop", () => running.assistantText().length > 20, 60_000);
    const runId = [...running.runs.values()].find((run) => run.status === "running")?.id;
    assert(runId, "streaming run missing");
    await dispatch(c, { type: "run.interrupt", threadId: tid, runId });
    await waitFor("Stop settles run", () => running.settled(), 30_000);
    running.stop();
    return "DO SQLite 073–076: pin/archive persisted; portable side chat answered; Stop settled streaming run";
  });

  await check("force-stop", async () => {
    await seedPrimary();
    const c = alicePrimary;
    const tid = await launch(c, projectId, "Force stop [[fake:long 2000]] [[fake:delay 50]]", "Force stop fixture");
    const running = watchThread(c, tid);
    await waitFor("streaming before Force stop", () => running.assistantText().length > 20, 60_000);
    const runId = [...running.runs.values()].find((run) => run.status === "running")?.id;
    assert(runId, "streaming run missing");
    const result = await c.ok("orchestration.forceStopThread", { threadId: tid, runId });
    await waitFor("Force stop settles run", () => running.settled(), 30_000);
    running.stop();
    const other = await launch(c, projectId, "After Force stop [[fake:text still available]]", "After Force stop");
    const answer = watchThread(c, other);
    await waitFor("unrelated chat still answers", () => answer.settled() && answer.assistantText().includes("still available"), 60_000);
    answer.stop();
    return `Force stop ${result.outcome}; another chat answered afterward`;
  });

  await check("files-and-attachments", async () => {
    await seedPrimary();
    const c = alicePrimary;
    const computerCalls = async () => (await (await fetch(`http://127.0.0.1:${COMPUTERD_PORT}/_fake/calls`)).json()).filter((l) => l.includes(" sp1 ") && !/^GET sp1 computer\s*$/.test(l));
    // Status probes (GET /computer) never start a computer. Chatting never woke the computer: the chat folder exists only as a DO record so far.
    assert((await computerCalls()).length === 0, `computerd was called while chatting: ${JSON.stringify(await computerCalls()).slice(0, 300)}`);
    const projection = await c.ok("orchestration.getThreadProjection", { threadId: firstThreadId });
    const cwd = projection.thread?.worktreePath ?? projection.projection?.thread?.worktreePath;
    assert(cwd?.startsWith("/sandbox/space/chats/"), `chat folder ${cwd}`);
    // Files in the chat folder go to the computer.
    await c.ok("projects.writeFile", { cwd, relativePath: "report.csv", contents: "a,b\n1,2\n" });
    const host = join(RUN, "computers/sp1", cwd.slice("/sandbox".length), "report.csv");
    assert(existsSync(host), `report.csv not on the computer (${host})`);
    const listed = await c.ok("projects.listEntries", { cwd, directoryPath: "" });
    assert(JSON.stringify(listed).includes("report.csv"), `listEntries: ${JSON.stringify(listed).slice(0, 300)}`);
    const read = await c.ok("projects.readFile", { cwd, relativePath: "report.csv" });
    assert(read.contents === "a,b\n1,2\n", `readFile: ${JSON.stringify(read).slice(0, 200)}`);
    // T3's home is not reachable through file RPCs (secrets live there).
    const secret = await c.call("projects.readFile", { cwd, relativePath: "/baskule/spaces/sp1/userdata/settings.json" });
    assert(secret._tag === "Failure", "an absolute path into T3's home was readable");
    const outside = await c.call("projects.readFile", { cwd, relativePath: "../../../../etc/passwd" });
    assert(outside._tag === "Failure", "a path outside the workspace was readable");
    // Download through a signed asset URL.
    const url = await c.ok("assets.createUrl", { resource: { _tag: "workspace-file", threadId: firstThreadId, path: "report.csv", disposition: "attachment" } });
    const download = await http(`/s/sp1${url.relativeUrl}`, { headers: as(alice) });
    const body = await download.text();
    assert(download.ok && body === "a,b\n1,2\n", `download ${download.status} ${body.slice(0, 200)}`);
    // Attachments: signed upload, a message carrying it, and a signed download.
    const bytes = new TextEncoder().encode("attached notes");
    const upload = await c.ok("attachments.createUploadUrl", { type: "file", name: "notes.txt", mimeType: "text/plain", sizeBytes: bytes.length });
    const put = await http(`/s/sp1${upload.relativeUrl}`, { method: "POST", headers: { ...as(alice), "content-type": "text/plain" }, body: bytes });
    assert(put.ok, `upload ${put.status} ${await put.text()}`);
    const thread = watchThread(c, firstThreadId);
    await dispatch(c, { type: "message.dispatch", createdBy: "user", creationSource: "web", threadId: firstThreadId, messageId: `message:attach:${crypto.randomUUID()}`, text: "see attached [[fake:text got it]]", attachments: [{ type: "file", id: upload.attachmentId, name: "notes.txt", mimeType: "text/plain", sizeBytes: bytes.length }], dispatchMode: { type: "queue_after_active" } });
    const sent = await waitFor("message with attachment", () => thread.userMessages().find((m) => m.attachments?.length), 30_000);
    const claimed = sent.attachments[0];
    const asset = await c.ok("assets.createUrl", { resource: { _tag: "attachment", attachmentId: claimed.id } });
    const got = await http(`/s/sp1${asset.relativeUrl}`, { headers: as(alice) });
    assert(got.ok && (await got.text()) === "attached notes", `attachment download ${got.status}`);
    await waitFor("turn settled", () => thread.settled(), 60_000);
    const staged = join(RUN, "computers/sp1", cwd.slice("/sandbox".length), "uploads", claimed.id, "notes.txt");
    assert(readFileSync(staged, "utf8") === "attached notes", "attachment bytes did not reach the computer");
    thread.stop();
    return `computer untouched while chatting; write/list/read/download via computerd; attachment ${claimed.id} round-trip`;
  });

  await check("pi-tool-approval", async () => {
    const c = await RpcClient.open(BASE, "spapproval", alice);
    const pid = (await c.ok("projects.ensureScratch", {})).projectId;
    const read = '[[fake:tool ls {"path":"."}]]';
    const inside = '[[fake:tool write {"path":"approval.txt","content":"approved fixture"}]]';
    const outsidePath = "/sandbox/space/outside-approval.txt";
    const outside = `[[fake:tool write ${JSON.stringify({ path: outsidePath, content: "declined fixture" })}]]`;
    const projection = async (threadId) => {
      const result = await c.ok("orchestration.getThreadProjection", { threadId });
      return result.projection ?? result;
    };
    const approvalAfter = async (threadId, completedItem) => {
      try {
        return await waitFor("tool completed before approval", async () => {
          const p = await projection(threadId);
          const request = p.runtimeRequests.find((r) => r.status === "pending");
          return request && p.turnItems.some((item) => item.status === "completed" &&
            completedItem(item)) ? request : null;
        }, 30_000);
      } catch (error) {
        const p = await projection(threadId);
        const calls = await fetch(`http://127.0.0.1:${COMPUTERD_PORT}/_fake/calls`).catch(() => null);
        throw new Error(JSON.stringify({ requests: p.runtimeRequests, items: p.turnItems, calls: calls?.ok ? await calls.json() : null }), { cause: error });
      }
    };
    try {
      const strict = await launch(c, pid, `${read} ${inside}`, "Approve writes", MODEL, "approval-required");
      const strictRequest = await approvalAfter(strict, (item) => item.type === "dynamic_tool" && item.toolName === "ls");
      await dispatch(c, { type: "runtime-request.respond", threadId: strict, requestId: strictRequest.id, decision: "accept" });
      const strictProjection = await waitFor("accepted write", async () => {
        const p = await projection(strict);
        return p.runs.some((run) => run.status === "completed") ? p : null;
      }, 60_000);
      const accepted = await c.ok("projects.readFile", { cwd: strictProjection.thread.worktreePath, relativePath: "approval.txt" });
      assert(accepted.contents === "approved fixture", "the approved write did not execute");

      const automatic = await launch(c, pid, `${inside} ${outside}`, "Auto-accept workspace edits", MODEL, "auto-accept-edits");
      const automaticRequest = await approvalAfter(automatic, (item) => item.type === "file_change" && item.fileName === "approval.txt");
      const autoProjection = await projection(automatic);
      const autoAccepted = await c.ok("projects.readFile", { cwd: autoProjection.thread.worktreePath, relativePath: "approval.txt" });
      assert(autoAccepted.contents === "approved fixture", "the workspace write did not execute automatically");
      await dispatch(c, { type: "runtime-request.respond", threadId: automatic, requestId: automaticRequest.id, decision: "decline" });
      await waitFor("declined outside write", async () =>
        (await projection(automatic)).runs.some((run) => run.status === "completed"), 60_000);
      assert(!existsSync(join(RUN, "computers/spapproval", outsidePath.slice("/sandbox".length))), "the declined write executed");
      return "reads bypass approval, in-workspace writes follow the selected mode, outside writes need approval";
    } finally { c.close(); }
  });

  await check("revoke-closes-sockets", async () => {
    await seedPrimary();
    const bobSocket = await RpcClient.open(BASE, "sp1", bob);
    const bobShell = watchShell(bobSocket);
    await waitFor("Bob shell snapshot", () => bobShell.ready, 10_000);
    const status1 = await (await http("/control/sp1/_baskule/status")).json();
    assert(status1.awake === true && status1.sockets >= 2, `status ${JSON.stringify(status1)}`);
    const r = await (await http("/control/sp1/_baskule/revoke", { method: "POST", body: JSON.stringify({ userId: bob.userId }) })).json();
    const closed = await Promise.race([bobSocket.closed, sleep(5000).then(() => null)]);
    assert(closed && closed.code === 4401, `Bob's socket not closed with 4401: ${JSON.stringify(closed)} (${JSON.stringify(r)})`);
    // Alice is untouched.
    await alicePrimary.ok("server.getConfig", {});
    // The 60 s recheck closes a socket whose session ControlCell no longer vouches for.
    const bob2 = { ...bob, sessionId: "ba-bob-2" };
    const again = await RpcClient.open(BASE, "sp1", bob2);
    await (await http("/_test/revoked", { method: "POST", body: JSON.stringify([bob2.sessionId]) })).json();
    const rc = await (await http("/control/sp1/_baskule/recheck", { method: "POST" })).json();
    const closed2 = await Promise.race([again.closed, sleep(5000).then(() => null)]);
    assert(closed2?.code === 4401 && rc.closed === 1, `recheck did not close Bob's socket: ${JSON.stringify(rc)} ${JSON.stringify(closed2)}`);
    await alicePrimary.ok("server.getConfig", {});
    return `push revoke closed=${r.closed} revoked=${r.revoked}; recheck checked=${rc.checked} closed=${rc.closed}`;
  });

  let webhookTask;
  await check("webhook", async () => {
    await seedPrimary();
    const c = alicePrimary;
    const upsert = await c.ok("scheduledTasks.upsert", {
      title: "Hook task", prompt: "Webhook said {{body.msg}} [[fake:text hook done]]", enabled: true,
      schedule: { type: "webhook" }, projectId, workspaceStrategy: { type: "root" }, modelSelection: MODEL,
      runtimeMode: "full-access", interactionMode: "default",
    });
    webhookTask = upsert.task ?? upsert;
    const path = webhookTask.webhook?.path;
    assert(webhookTask.webhook?.url?.startsWith(`${BASE}/hooks/sp1/`), `webhook url ${webhookTask.webhook?.url}`);
    assert(path?.startsWith("/api/hooks/"), `webhook path ${JSON.stringify(webhookTask.webhook)}`);
    const publicPath = `/hooks/sp1/${path.slice("/api/hooks/".length)}`;
    const res = await http(publicPath, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ msg: "hello-hook" }) });
    assert(res.status >= 200 && res.status < 300, `webhook POST ${res.status} ${await res.text()}`);
    const bad = await http(`/hooks/sp1/${webhookTask.id}/wrong-token`, { method: "POST", body: "{}" });
    assert(bad.status >= 400, `a wrong token must fail, got ${bad.status}`);
    const deliveries = await waitFor("delivery recorded", async () => {
      const d = await c.ok("scheduledTasks.listWebhookDeliveries", { id: webhookTask.id });
      return d.deliveries.length > 0 ? d.deliveries : null;
    }, 20_000);
    return `public URL shape <origin>${publicPath.replace(/\/[^/]+$/, "/<token>")} → ${deliveries[0].outcome}`;
  });

  await check("schedule-fires-via-alarm", async () => {
    await seedPrimary();
    if (args.includes("--skip-schedule")) return "skipped";
    const c = alicePrimary;
    const upsert = await c.ok("scheduledTasks.upsert", {
      title: "Every minute", prompt: "Scheduled ping [[fake:text tick]]", enabled: true,
      schedule: { type: "interval", everyMs: 60_000 }, projectId, workspaceStrategy: { type: "root" }, modelSelection: MODEL,
      runtimeMode: "full-access", interactionMode: "default",
    });
    const task = upsert.task ?? upsert;
    assert(task.nextRunAt, "no nextRunAt");
    alicePrimary.close();
    await alicePrimary.closed;
    alicePrimary = null;
    // Put the space to sleep: stop disposes T3; only the DO alarm can wake it now.
    const stopped = await (await http("/control/sp1/_baskule/stop", { method: "POST" })).json();
    const asleep = await (await http("/control/sp1/_baskule/status")).json();
    assert(asleep.awake === false, `still awake after stop: ${JSON.stringify(asleep)} (${JSON.stringify(stopped)})`);
    const dueIn = Date.parse(task.nextRunAt) - Date.now();
    log(`  schedule due in ${Math.round(dueIn / 1000)} s; space asleep`);
    await waitFor("alarm woke the space", async () => (await (await http("/control/sp1/_baskule/status")).json()).awake, dueIn + 30_000, 1000);
    const c2 = await RpcClient.open(BASE, "sp1", alice);
    let scheduledTasks = [];
    const unsubscribe = c2.stream("scheduledTasks.subscribe", {}, (list) => { scheduledTasks = list.tasks; });
    const ran = await waitFor("scheduled run recorded", () => scheduledTasks.find((t) => t.id === task.id && t.runCount > 0), 30_000);
    unsubscribe();
    await c2.ok("scheduledTasks.setEnabled", { id: task.id, enabled: false });
    c2.close();
    return `ran ${ran.runCount}x (${ran.lastRunStatus}) after an alarm wake`;
  });

  await check("persistence-across-restart", async () => {
    await seedPrimary();
    const environmentIdBefore = (await (await http("/s/sp1/.well-known/t3/environment", { headers: as(alice) })).json()).environmentId;
    const active = await RpcClient.open(BASE, "sp1", alice);
    let closed;
    void active.closed.then(value => { closed = value; });
    const stopped = await http("/control/sp1/_baskule/stop", { method: "POST" });
    assert(stopped.ok, `stop failed: ${stopped.status} ${await stopped.text()}`);
    const close = await waitFor("space stop closes its open socket", () => closed, 10_000);
    assert(close.code === 1001, `wrong stop close code: ${close.code}`);
    await stop("workerd");
    await startWorkerd({ clean: false });
    const c = await RpcClient.open(BASE, "sp1", alice);
    const envAfter = await (await http("/s/sp1/.well-known/t3/environment", { headers: as(alice) })).json();
    assert(envAfter.environmentId && envAfter.environmentId === environmentIdBefore, `environmentId changed: ${environmentIdBefore} → ${envAfter.environmentId}`);
    const projection = await c.ok("orchestration.getThreadProjection", { threadId: firstThreadId });
    const text = JSON.stringify(projection);
    assert(text.includes("PELICAN-42"), "user message lost across the restart");
    assert(text.includes("word") && text.includes("Renamed pelican"), "assistant text or rename lost across the restart");
    // The chat folder record survived too: a follow-up turn opens the provider session in it.
    const thread = watchThread(c, firstThreadId);
    await dispatch(c, { type: "message.dispatch", createdBy: "user", creationSource: "web", threadId: firstThreadId, messageId: `message:after-restart:${crypto.randomUUID()}`, text: "follow-up [[fake:text still here]]", attachments: [], dispatchMode: { type: "queue_after_active" } });
    await waitFor("follow-up answered", () => thread.assistantText().includes("still here"), 60_000);
    const followUp = thread.userMessages().find((m) => m.text.startsWith("follow-up"));
    assert(followUp?.author?.id === alice.userId, `message.dispatch author ${JSON.stringify(followUp?.author)}`);
    thread.stop();
    c.close();
    return "environmentId, history, rename and chat folder intact; follow-up turn answered";
  });

  await check("long-thread-history", async () => {
    const c = await RpcClient.open(BASE, "sphistory", alice);
    const pid = (await c.ok("projects.ensureScratch", {})).projectId;
    const tid = await launch(c, pid, "History turn 0 [[fake:text answer 0]]", "Long history");
    const thread = watchThread(c, tid);
    const get = async (suffix) => {
      const r = await http(`/s/sphistory/api/orchestration/threads/${tid}${suffix}`, { headers: { ...as(alice), "x-t3-orchestration-protocol": "2" } });
      assert(r.ok, `history HTTP ${r.status}: ${await r.clone().text()}`);
      return r.json();
    };
    try {
      await waitFor("first history turn", () => thread.settled(), 60_000);
      for (let turn = 1; turn < 12; turn++) {
        await dispatch(c, { type: "message.dispatch", createdBy: "user", creationSource: "web", threadId: tid, messageId: `message:history:${turn}`, text: `History turn ${turn} [[fake:text answer ${turn}]]`, attachments: [], dispatchMode: { type: "queue_after_active" } });
        await waitFor(`history turn ${turn}`, () => thread.runs.size === turn + 1 && thread.settled(), 60_000);
      }
      // A work group over the 150-item inline ceiling exercises deferred-work SQL in a real DO.
      const tools = Array.from({ length: 151 }, () => "[[fake:tool *list_scheduled_tasks {}]]").join(" ");
      await dispatch(c, { type: "message.dispatch", createdBy: "user", creationSource: "web", threadId: tid, messageId: "message:history:work", text: `Inspect schedules ${tools} [[fake:delay 0]]`, attachments: [], dispatchMode: { type: "queue_after_active" } });
      await waitFor("long work turn", () => thread.runs.size === 13 && thread.settled(), 300_000);
      const full = (await get("")).projection;
      const bounded = await get("/bounded?deferWork=1");
      assert(bounded.hasMoreHistory && bounded.historyCursor, "long thread needs a bounded snapshot and cursor");
      const rows = [...bounded.projection.visibleTurnItems];
      let cursor = bounded.historyCursor;
      let pages = 0;
      while (cursor) {
        assert(++pages <= 20, "history cursor did not terminate");
        const page = await get(`/history?deferWork=1&cursor=${encodeURIComponent(cursor)}`);
        rows.unshift(...page.items);
        cursor = page.nextCursor;
      }
      const ids = rows.map((row) => row.item.id);
      assert(new Set(ids).size === ids.length, "history repeats item ids across pages");
      const all = new Set(ids);
      let deferred = 0;
      for (const row of rows) {
        if (!row.item.deferredWork) continue;
        deferred++;
        // Expanding work replaces its collapsed first item; the work page includes that anchor.
        all.delete(row.item.id);
        let expanded = 0;
        let workCursor = row.item.deferredWork.cursor;
        while (workCursor) {
          const page = await get(`/history?view=work&cursor=${encodeURIComponent(workCursor)}&throughEntryId=${encodeURIComponent(row.sourceItemId)}`);
          for (const work of page.items) {
            assert(!all.has(work.item.id), `duplicate deferred item ${work.item.id}`);
            all.add(work.item.id);
            expanded++;
          }
          workCursor = page.nextCursor;
        }
        assert(expanded === row.item.deferredWork.itemCount, `deferred group omitted work: ${expanded}/${row.item.deferredWork.itemCount}`);
      }
      assert(deferred > 0, "no deferred work group exercised");
      assert(full.turnItems.every((item) => all.has(item.id)), `history omitted ${full.turnItems.filter((item) => !all.has(item.id)).length} persisted items`);
      return `${pages} cursor pages, ${deferred} deferred groups, ${all.size} unique items; every persisted item covered`;
    } finally { thread.stop(); c.close(); }
  });

  await check("question-across-restart", async () => {
    let c = await RpcClient.open(BASE, "spquestion", alice);
    const pid = (await c.ok("projects.ensureScratch", {})).projectId;
    const question = { question: "Pick a color", options: [{ label: "Blue" }, { label: "Red" }] };
    const tid = await launch(c, pid, `Ask [[fake:tool question ${JSON.stringify(question)}]]`, "Restart question");
    const projection = async () => {
      const p = await c.ok("orchestration.getThreadProjection", { threadId: tid });
      return p.projection ?? p;
    };
    try {
      const { request, questionId } = await waitFor("pending question with persisted form", async () => {
        const p = await projection();
        const request = p.runtimeRequests.find((r) => r.kind === "user_input" && r.status === "pending");
        const form = request && p.turnItems.find((item) => item.type === "user_input_request" && item.requestId === request.id);
        return form?.questions[0] ? { request, questionId: form.questions[0].id } : null;
      }, 60_000);
      c.close();
      await c.closed;
      await stop("workerd");
      await startWorkerd({ clean: false });
      c = await RpcClient.open(BASE, "spquestion", alice);
      const recovered = await waitFor("recover persisted question", async () => (await projection()).runtimeRequests.find((r) => r.id === request.id && r.status === "pending" && r.responseCapability.type === "message"), 30_000);
      const priorMessageIds = new Set((await projection()).messages.map((message) => message.id));
      await dispatch(c, { type: "runtime-request.respond", threadId: tid, requestId: recovered.id, answers: { [questionId]: "Blue" } });
      const answered = await waitFor("recovered answer completed", async () => {
        const p = await projection();
        return p.runtimeRequests.find((r) => r.id === request.id)?.status === "resolved" && p.messages.some((m) => m.role === "assistant" && m.text.includes("Blue")) && p.runs.every((r) => ["completed", "cancelled", "interrupted", "failed"].includes(r.status)) ? p : null;
      }, 60_000);
      const responses = answered.messages.filter((m) => m.role === "user" && !priorMessageIds.has(m.id) && m.text.includes("Blue"));
      assert(responses.length === 1, `recovered answer sent ${responses.length} times`);
      const modelRequests = await (await fetch(`http://127.0.0.1:${LLM_PORT}/_fake/requests`)).json();
      const answerRequests = modelRequests.filter((body) => {
        const user = body.messages.findLast((message) => message.role === "user");
        const text = typeof user?.content === "string"
          ? user.content
          : user?.content?.filter((part) => part.type === "text").map((part) => part.text).join("\n");
        return text?.includes(responses[0].text) && !text.includes("Return JSON with keys title and needsRefinement");
      });
      assert(answerRequests.length === 1, `recovered answer reached the model ${answerRequests.length} times`);
      assert(answered.runtimeRequests.filter((r) => r.id === request.id).length === 1, "question duplicated after restart");
      return "pending question survived cell reboot; one answer message and one completed response";
    } finally { c.close(); }
  });

  await check("space-isolation-and-delete", async () => {
    await seedPrimary();
    const c = await RpcClient.open(BASE, "sp2", bob);
    const shell = watchShell(c);
    const pid = (await c.ok("projects.ensureScratch", {})).projectId;
    const tid = await launch(c, pid, "Bob's space [[fake:text ok]]", "Bob chat");
    await waitFor("sp2 thread", () => shell.threads.has(tid), 20_000);
    assert(!shell.threads.has(firstThreadId), "sp1's thread visible in sp2");
    c.close();
    await c.closed;
    const del = await http("/control/sp2/_baskule/delete", { method: "POST" });
    const deleted = await del.json();
    assert(del.ok && deleted.computer?.spaceId === "sp2", `delete ${del.status} ${JSON.stringify(deleted)}`);
    assert(!existsSync(join(RUN, "computers/sp2")), "the computer volume was not deleted");
    const retired = await http("/s/sp2/api/orchestration/shell", { headers: as(bob) });
    assert(retired.status === 503 && (await retired.json()).error === "space_deleting",
      "stale authorization reopened the deleted space");
    return "two spaces isolated in one isolate; delete wiped sp2";
  });

  await check("status-without-boot", async () => {
    const r = await (await http("/control/sp-never/_baskule/status")).json();
    assert(r.awake === false && r.sockets === 0, JSON.stringify(r));
    const revoke = await (await http("/control/sp-never/_baskule/revoke", { method: "POST", body: JSON.stringify({ userId: "x" }) })).json();
    assert(revoke.closed === 0, JSON.stringify(revoke));
    const again = await (await http("/control/sp-never/_baskule/status")).json();
    assert(again.awake === false, "revoke booted T3");
    return JSON.stringify(r);
  });

  await check("shell-without-boot", async () => {
    const space = "sp-shell";
    const stat = async () => (await http(`/control/${space}/_baskule/status`)).json();
    const descriptor = async () => {
      const response = await http(`/s/${space}/.well-known/t3/environment`, { headers: as(alice) });
      assert(response.ok, `descriptor ${response.status}: ${await response.clone().text()}`);
      return (await response.json()).environmentId;
    };
    const shell = async () => {
      const response = await http(`/s/${space}/api/orchestration/shell`, {
        headers: { ...as(alice), "x-t3-orchestration-protocol": "2" },
      });
      assert(response.ok, `shell ${response.status}: ${await response.clone().text()}`);
      return response.json();
    };
    const id = await descriptor();
    assert(id, "no persisted environment ID");
    const empty = await shell();
    assert(empty.snapshotSequence === 0 && empty.threads.length === 0, JSON.stringify(empty));
    assert(!(await stat()).awake, "describing an empty space booted T3");
    const client = await RpcClient.open(BASE, space, alice);
    let projectId;
    try {
      projectId = (await client.ok("projects.ensureScratch", {})).projectId;
      assert(await descriptor() === id, "the running server changed the environment ID");
    } finally { client.close(); await client.closed; }
    const stopped = await http(`/control/${space}/_baskule/stop`, { method: "POST" });
    assert(stopped.ok, `stop ${stopped.status}`);
    const stored = await shell();
    assert(stored.projects.some(({ id }) => id === projectId), "the cold shell missed the committed project");
    assert(!(await stat()).awake, "reading the committed shell booted T3");
    return "empty and committed shells served with T3 asleep; environment ID preserved";
  });
}

let exitCode = 1;
try {
  await main();
  const unmatched = only && [...only].filter((name) => !results.some((result) => result.name === name));
  if (unmatched?.length) throw new Error(`No SpaceCell checks match: ${unmatched.join(", ")}`);
  if (!results.length) throw new Error("No SpaceCell checks ran");
  exitCode = results.every((r) => r.ok) ? 0 : 1;
} catch (e) {
  log(`runner error: ${e?.stack ?? e}`);
} finally {
  const passed = results.filter((r) => r.ok).length;
  log(`${passed}/${results.length} checks passed`);
  if (!args.includes("--keep")) for (const name of Object.keys(procs)) await stop(name);
  else log(`kept running: ${Object.entries(procs).map(([n, p]) => `${n}=${p.pid}`).join(" ")}`);
  process.exit(exitCode);
}
