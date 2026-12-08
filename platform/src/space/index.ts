// SpaceCell: one Durable Object per space running T3 and embedded Pi (../agent) on one SQLite database
// through one shared SQL client. T3 is built for workerd from the fork (apps/server/src/baskule/workerd, bundled
// into ./t3/space-cell.js by ./sync-bundle.sh). Contract: platform/src/shared/contract.ts and platform/README.md.
//
// Lifecycle:
// - Descriptor, shell and control reads can use stored state without booting T3.
// - T3, Pi and their SQLite client belong to the same Durable Object instance.
// - one alarm multiplexes: the 60 s socket recheck, a heartbeat while runs are active, the next
//   scheduled task or snooze, and the idle check that disposes the embedded runtimes;
//   Pi keeps its own deadline on the same alarm (./alarms.ts).
import type { SqlClient } from "effect/sql/SqlClient";
import { PiJobs } from "../agent/pi/extensions/jobs";
import { UsageReporter } from "../agent/usage";
import { DurableObject } from "cloudflare:workers";
import { authorQuery, resolveTurnAuthor } from "../agent/turn-author";
import { PiRuntime } from "../agent/pi/runtime";
import { UNCONFIGURED_AI, type AgentEnv } from "../agent/config";
import { SpaceAlarms } from "./alarms";
import { BASE_HEADER, SPACE_CONTROL, type RevokeRequest, type SpaceStatus } from "../shared/contract";
import { RECHECK_INTERVAL_MS, recheckSockets, type ControlNamespace } from "../shared/recheck";
import type { SpaceServer, SpaceDatabase, makeSpaceAttachmentFiles } from "./t3/space-cell.js";
import type { UsageLimitSettings } from "../../../app/packages/contracts/src/baskule-usage";
import { Computerd } from "../agent/computerd";
import { syncSkills } from "../agent/plugin-skills";
import type { SpacePlugins } from "../../../app/packages/contracts/src/baskule-plugins";
import type { ProductSettings } from "../control/settings";

const loadBundle = () => import("./t3/space-cell.js");
if (typeof __BASKULE_T3_BUILD__ === "string") void loadBundle();

export const SPACE_DRAIN_PATH = "/_baskule/drain-sockets";
// The standalone backend and its actors share this isolate. Keep only spaces with live sockets.
export const spacesWithSockets = new Map<string, number>();
let drainingSockets = false;

export function beginSocketDrain() {
  drainingSockets = true;
}

export const SPACE_STOP_PATH = "/_baskule/stop";
/** Runs the 60 s socket recheck now (ops and tests; internal like every /_baskule path). */
export const SPACE_RECHECK_PATH = "/_baskule/recheck";
/** Idle time (no request, no socket, no active run) after which T3 is disposed. */
export const IDLE_DISPOSE_MS = 5 * 60_000;
/** Alarm cadence to observe completion of disconnected runs and retry failed alarms. */
export const RUN_HEARTBEAT_MS = 10_000;
/** How long an alarm that boots T3 for due work keeps the event open (T3's scheduler ticks every 5 s). */
const DUE_WORK_WAIT_MS = 7_000;
const USAGE_RETRY_MS = 5_000;
const ATTACHMENT_SWEEP_DELAY_MS = 10_000;
const SPACE_DELETING = "baskule:spaceDeleting";

export interface SpaceEnv extends Omit<AgentEnv, "AI"> {
  ATTACHMENTS: R2Bucket;
  CONTROL: ControlNamespace;
  SPACE: { getByName(name: string): { fetch(req: Request): Promise<Response> } };
  PUBLIC_ORIGINS?: string;
  BASKULE_LOG_LEVEL?: string;
  /** OTLP/HTTP traces endpoint (`…/v1/traces`) for T3's spans in this cell; unset or empty: no export. */
  OTLP_TRACES_URL?: string;
}

interface CachedStatus {
  activeRuns: number;
  nextWakeAt: number | null;
  updatedAt: number;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class SpaceCell extends DurableObject<SpaceEnv> {
  private booting: Promise<SpaceServer> | null = null;
  private agent: PiRuntime | null = null;
  private usage: Promise<UsageReporter> | null = null;
  private database: Promise<SpaceDatabase> | null = null;
  private agentStarting: Promise<PiRuntime> | null = null;
  private agentAlarm: Promise<void> | null = null;
  private closing: Promise<void> | null = null;
  private wiping: Promise<Response> | null = null;
  private deleting: Promise<boolean> | null = null;
  private attachments: ReturnType<typeof makeSpaceAttachmentFiles> | null = null;
  private attachmentSweep: Promise<number | null> | null = null;
  private settings: Promise<ProductSettings & { apiKey: string; usageLimits?: UsageLimitSettings; plugins: SpacePlugins }> | null = null;
  private alarms = new SpaceAlarms(this.ctx.storage);

  /** The one SQL client of this cell's lifetime: T3 and Pi share its transactions and semaphore. */
  private sharedDatabase(): Promise<SpaceDatabase> {
    if (this.database) return this.database;
    this.database = (async () => {
      const { createSpaceSqlClient } = await loadBundle();
      const storage = this.ctx.storage;
      const pending = storage.sql.exec(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='baskule_usage_outbox'",
      ).toArray().length > 0 && storage.sql.exec(
        "SELECT 1 FROM baskule_usage_outbox WHERE record IS NOT NULL LIMIT 1",
      ).toArray().length > 0;
      if (pending) await this.scheduleUsage();
      return createSpaceSqlClient(storage as never);
    })().catch(error => { this.database = null; throw error; });
    return this.database;
  }

  private scheduleUsage() {
    return this.alarms.schedule("usage", Date.now() + USAGE_RETRY_MS);
  }

  private usageReporter(spaceId: string) {
    return this.usage ??= (async () => {
      const [database, settings, { makePiSessionFiles, SPACES_HOME }] = await Promise.all([
        this.sharedDatabase(), this.loadSettings(spaceId), loadBundle(),
      ]);
      const files = makePiSessionFiles(this.ctx.storage as never, database.client, `${SPACES_HOME}/${spaceId}`);
      const ai = settings.ai;
      const cost = ai?.model.cost;
      const prices = ai ? {
        [`${ai.providerId}/${ai.model.id}`]: {
          input: cost?.input ?? 0, output: cost?.output ?? 0,
          cacheRead: cost?.cache_read, cacheWrite: cost?.cache_write,
        },
      } : {};
      return new UsageReporter(database.client as SqlClient, spaceId, prices,
        settings.usageLimits ?? { enabled: false, rules: [] }, files,
        (path, body) => this.env.CONTROL.getByName("control").fetch(new Request(`http://control${path}`, {
          method: "POST", headers: { "content-type": "application/json", "x-baskule-internal": "1" },
          body: JSON.stringify(body), signal: AbortSignal.timeout(2_000),
        })),
        () => this.scheduleUsage(),
      );
    })().catch(error => { this.usage = null; throw error; });
  }

  private localAgent(): Promise<PiRuntime> {
    if (this.agent) return Promise.resolve(this.agent);
    if (this.agentStarting) return this.agentStarting;
    this.agentStarting = this.createLocalAgent().finally(() => { this.agentStarting = null; });
    return this.agentStarting;
  }

  private async backgroundJobs(spaceId: string) {
    const database = await this.sharedDatabase();
    const computer = new Computerd(this.env.COMPUTERD_URL ?? "", this.env.COMPUTERD_TOKEN ?? "", spaceId);
    return new PiJobs(this.ctx.storage, database.client as SqlClient, computer, at => this.alarms.schedule("jobs", at));
  }

  private async createLocalAgent(): Promise<PiRuntime> {
    const id = await this.spaceId();
    const database = await this.sharedDatabase();
    const settings = await this.loadSettings(id);
    const { makePiSessionFiles, SPACES_HOME } = await loadBundle();
    const files = makePiSessionFiles(this.ctx.storage as never, database.client, `${SPACES_HOME}/${id}`);
    const usage = await this.usageReporter(id);
    const jobs = await this.backgroundJobs(id);
    return this.agent ??= new PiRuntime(this.alarms.forAgent(), { ...this.env,
      AI: settings.ai && { ...settings.ai, apiKey: settings.apiKey }, PLUGINS: settings.plugins,
    }, id, files, { fetch: req => this.fetch(req) }, promise => this.ctx.waitUntil(promise), {
      control: this.env.CONTROL.getByName("control"),
      author: sessionFile => resolveTurnAuthor(sessionFile, authorQuery(database.client)),
    }, usage, jobs);
  }

  private loadSettings(spaceId: string) {
    return this.settings ??= this.env.CONTROL.getByName("control").fetch(new Request("http://control/_baskule/settings", {
      method: "POST", headers: { "content-type": "application/json", "x-baskule-internal": "1" }, body: JSON.stringify({ spaceId }),
    })).then(async r => {
      if (!r.ok) {
        await r.body?.cancel();
        throw new Error(`Installation settings unavailable (${r.status})`);
      }
      return await r.json() as ProductSettings & { apiKey: string; usageLimits?: UsageLimitSettings; plugins: SpacePlugins };
    }).catch(error => { this.settings = null; throw error; });
  }

  private async refreshComputerSkills() {
    if (!this.env.COMPUTERD_URL || !this.env.COMPUTERD_TOKEN) return;
    const id = this.spaceIdCache ?? await this.ctx.storage.get<string>("baskule:spaceId");
    if (!id) return; // Never-opened spaces cannot have started a computer through this cell.
    const computer = new Computerd(this.env.COMPUTERD_URL, this.env.COMPUTERD_TOKEN, id);
    const status = await computer.status() as { running?: boolean };
    if (!status.running) return;
    const skills = (await this.loadSettings(id)).plugins.skills;
    if (!skills.length && !await this.ctx.storage.get("baskule:plugin-skills")) return;
    await syncSkills(computer, skills);
    await this.ctx.storage.put("baskule:plugin-skills", skills.length > 0);
  }


  private server: SpaceServer | null = null;
  private requests = 0;
  private lastActivity = Date.now();
  private spaceIdCache: string | null = null;

  private async spaceId(req?: Request): Promise<string> {
    if (this.spaceIdCache) return this.spaceIdCache;
    const base = req?.headers.get(BASE_HEADER) ?? "";
    const fromHeader = /^\/s\/([A-Za-z0-9_-]{1,128})$/.exec(base)?.[1];
    const stored = await this.ctx.storage.get<string>("baskule:spaceId");
    const id = stored ?? fromHeader ?? null;
    if (!id) throw new Error("space id unknown: the first request must carry x-baskule-base");
    if (!stored) await this.ctx.storage.put("baskule:spaceId", id);
    this.spaceIdCache = id;
    return id;
  }

  private boot(spaceId: string): Promise<SpaceServer> {
    if (this.closing) return this.closing.then(() => this.boot(spaceId));
    if (this.booting) return this.booting;
    this.booting = this.startServer(spaceId).then(
      (server) => {
        this.server = server;
        console.log(JSON.stringify({ event: "space.booted", spaceId, bootMs: server.bootMs }));
        return server;
      },
      (error) => {
        this.booting = null;
        throw error;
      },
    );
    return this.booting;
  }

  private attachmentFiles(bundle: Awaited<ReturnType<typeof loadBundle>>, spaceId: string) {
    return this.attachments ??= bundle.makeSpaceAttachmentFiles({
      storage: this.ctx.storage,
      baseDir: `${bundle.SPACES_HOME}/${spaceId}`,
      spaceId,
      bucket: this.env.ATTACHMENTS,
      changed: async () => {
        await this.alarms.schedule("attachments", Date.now() + ATTACHMENT_SWEEP_DELAY_MS);
        await this.ctx.storage.sync();
      },
      sync: () => this.ctx.storage.sync(),
    });
  }

  private async startServer(spaceId: string): Promise<SpaceServer> {
    const settings = await this.loadSettings(spaceId);
    if (await this.ctx.storage.get("baskule:settingsChanged")) await this.ctx.storage.delete("baskule:settingsChanged");
    const database = await this.sharedDatabase();
    // Prepare the managed tree before T3 can start the computer through files or browser routes.
    if (settings.plugins.skills.length || await this.ctx.storage.get("baskule:plugin-skills")) await (await this.localAgent()).prepareSkills();
    const bundle = await loadBundle();
    return bundle.createSpaceServer({
      database,
      attachments: this.attachmentFiles(bundle, spaceId),
      push: {
        deliver: async (notification, environmentId) => {
          const response = await this.env.CONTROL.getByName("control").fetch(new Request("http://control/_baskule/push/deliver", {
            method: "POST", headers: { "x-baskule-internal": "1", "content-type": "application/json" },
            body: JSON.stringify({ spaceId, environmentId, notification }),
          }));
          await response.body?.cancel();
          if (!response.ok) throw new Error(`Push delivery failed (${response.status})`);
        },
        changed: () => this.scheduleAlarm(),
      },
      spaceId,
      storage: this.ctx.storage as never,
      agentFetch: async request => (await this.localAgent()).fetch(request),
      computerdUrl: this.env.COMPUTERD_URL,
      computerdToken: this.env.COMPUTERD_TOKEN,
      otlpTracesUrl: this.env.OTLP_TRACES_URL || undefined,
      llmModel: (settings.ai ?? UNCONFIGURED_AI).model.id,
      llmProviderId: (settings.ai ?? UNCONFIGURED_AI).providerId,
      publicOrigin: this.env.PUBLIC_ORIGINS?.split(",").map((o) => o.trim()).find(Boolean),
      logLevel: (this.env.BASKULE_LOG_LEVEL as "Info" | undefined) ?? "Warn",
      onSocketOpen: () => {
        spacesWithSockets.set(spaceId, (spacesWithSockets.get(spaceId) ?? 0) + 1);
        this.touch();
        void this.scheduleAlarm();
        return () => {
          const count = spacesWithSockets.get(spaceId) ?? 0;
          if (count > 1) spacesWithSockets.set(spaceId, count - 1);
          else spacesWithSockets.delete(spaceId);
          this.touch();
          void this.scheduleAlarm();
        };
      },
      waitUntil: promise => this.ctx.waitUntil(promise),
    });
  }

  private dispose(): Promise<void> {
    const previous = this.closing;
    const closing = (async () => { await previous; await this.disposeCurrent(); })()
      .finally(() => { if (this.closing === closing) this.closing = null; });
    this.closing = closing;
    return closing;
  }

  private async disposeCurrent(): Promise<void> {
    await this.agentAlarm?.catch(() => {});
    const server = this.server ?? (this.booting ? await this.booting.catch(() => null) : null);
    this.server = null;
    this.booting = null;
    try {
      if (server) {
        await this.cacheStatus(server).catch((e) => console.warn(`space cache on dispose: ${e}`));
        await server.dispose().catch((e) => console.warn(`space dispose: ${e}`));
      }
    } finally {
      await this.agentStarting?.catch(() => null);
      const agent = this.agent;
      this.agent = null;
      await agent?.dispose().catch(error => console.warn("Space agent disposal failed", error));
      try {
        const reporter = await this.usage;
        await reporter?.capture();
        await reporter?.flush();
      } catch (error) { console.warn("Space usage drain failed", error); }
      this.database = null;
      this.settings = null;
      this.usage = null;
      await this.alarms.clear("agent");
    }
  }

  private touch() {
    this.lastActivity = Date.now();
  }

  private async serve(fn: () => Promise<Response>) {
    this.requests++;
    this.touch();
    try { return await fn(); }
    finally {
      this.requests--;
      this.touch();
      await this.scheduleAlarm();
    }
  }

  private hasRuntime() {
    return this.booting || this.agentStarting || this.agent || this.database || this.usage || this.settings;
  }

  private hasActiveWork() {
    return this.requests > 0 || this.agent?.active() || !!this.server?.activeRuns() || !!this.server?.sockets().length;
  }

  private async cacheStatus(server: SpaceServer): Promise<CachedStatus> {
    const status = { activeRuns: server.activeRuns(), nextWakeAt: server.nextWakeAt(), updatedAt: Date.now() };
    const cached = await this.ctx.storage.get<CachedStatus>("baskule:status");
    if (!cached || cached.activeRuns !== status.activeRuns || cached.nextWakeAt !== status.nextWakeAt) {
      await this.ctx.storage.put("baskule:status", status);
    }
    return status;
  }

  /** One alarm for every purpose: the earliest of recheck, heartbeat, due work and idle check. */
  private async scheduleAlarm(): Promise<void> {
    const now = Date.now();
    const candidates: number[] = [];
    const server = this.server;
    if (server) {
      const status = await this.cacheStatus(server);
      if (server.sockets().length > 0) candidates.push(now + RECHECK_INTERVAL_MS);
      if (status.activeRuns > 0) candidates.push(now + RUN_HEARTBEAT_MS);
      if (status.nextWakeAt !== null) candidates.push(Math.max(status.nextWakeAt, now + 1_000));
    } else {
      const cached = await this.ctx.storage.get<CachedStatus>("baskule:status");
      if (cached?.nextWakeAt != null) candidates.push(Math.max(cached.nextWakeAt, now + 1_000));
      if (cached && cached.activeRuns > 0) candidates.push(now + RUN_HEARTBEAT_MS);
    }
    // Closing a socket or finishing an HTTP request reschedules this check. Direct Pi work
    // can finish without either, so poll for completion while its process is active.
    if (this.agent?.active()) candidates.push(now + RUN_HEARTBEAT_MS);
    if (this.hasRuntime() && !this.hasActiveWork()) candidates.push(Math.max(this.lastActivity + IDLE_DISPOSE_MS, now + 1_000));
    if (candidates.length === 0) {
      await this.alarms.clear("space");
      return;
    }
    const next = Math.min(...candidates);
    const current = await this.alarms.get("space");
    if (current === null || current > next || current <= now) await this.alarms.set("space", next);
  }

  async alarm(): Promise<void> {
    if (await this.isDeleting()) return;
    const cached = await this.ctx.storage.get<CachedStatus>("baskule:status");
    const due = await this.alarms.due(this.hasDueWork(cached, Date.now()));
    try {
      // The space's own checks run on every alarm; they reschedule themselves (scheduleAlarm).
      if (due.includes("agent")) {
        while (this.closing) await this.closing;
        const pending = this.agent?.alarm() ?? Promise.resolve();
        this.agentAlarm = pending;
        try { await pending; }
        finally { this.agentAlarm = null; }
      }
      if (due.includes("jobs")) {
        const spaceId = await this.spaceId();
        await (await this.backgroundJobs(spaceId)).poll(async job => {
          const server = await this.boot(spaceId);
          this.touch();
          await server.wakePiJob(job);
        });
      }
      if (due.includes("usage")) await (await this.usageReporter(await this.spaceId())).flush();
      if (due.includes("attachments")) await this.sweepAttachments();
      if (await this.isDeleting()) return;
      await this.spaceAlarm();
      await this.alarms.complete(due);
    } catch (error) {
      if (!(await this.isDeleting())) {
        for (const owner of new Set(["space", ...due])) await this.alarms.set(owner, Date.now() + RUN_HEARTBEAT_MS);
      }
      throw error;
    }
  }

  private hasDueWork(status: CachedStatus | undefined, now: number) {
    return (status?.nextWakeAt ?? Infinity) <= now + 2_000 || (status?.activeRuns ?? 0) > 0;
  }

  private async sweepAttachments() {
    const files = this.attachmentFiles(await loadBundle(), await this.spaceId());
    if (await this.isDeleting()) return;
    this.attachmentSweep = files.sweep();
    try {
      const next = await this.attachmentSweep;
      if (next !== null && !(await this.isDeleting())) await this.alarms.schedule("attachments", next);
    } finally {
      this.attachmentSweep = null;
    }
  }

  private async spaceAlarm(): Promise<void> {
    const now = Date.now();
    const cached = await this.ctx.storage.get<CachedStatus>("baskule:status");
    if (!this.server && this.hasDueWork(cached, now)) {
      // Due scheduled work (or a run to recover) with the cell asleep: boot and let T3's
      // scheduler pick it up within this event.
      await this.boot(await this.spaceId());
      await sleep(DUE_WORK_WAIT_MS);
    }
    const server = this.server;
    if (server) {
      await server.drainPushEffects();
      // a snoozed chat returns to everyone's inbox when due, even with no client connected.
      await server.wakeDueSnoozes().catch((e) => console.warn(`snooze wake: ${e}`));
      await this.recheck();
      const changed = server.activeRuns() === 0 && await this.ctx.storage.get("baskule:settingsChanged");
      if (changed) {
        await this.dispose();
        await this.refreshComputerSkills();
      }
    }
    if (this.hasRuntime() && !this.hasActiveWork() && Date.now() - this.lastActivity >= IDLE_DISPOSE_MS) {
      await this.dispose();
    }
    await this.scheduleAlarm();
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === SPACE_CONTROL.delete && req.method === "POST") {
      if (this.wiping) return json({ error: "space_deleting" }, 409);
      return this.wiping = this.wipe().finally(() => { this.wiping = null; });
    }
    if (await this.isDeleting()) return json({ error: "space_deleting" }, 503);
    if (url.pathname.startsWith("/_baskule/agent/")) {
      // T3 reaches its agent only after a boot stored the space id; a direct internal caller (the agent test
      // harness) names the space with x-baskule-base like the Worker does. A stored id always wins.
      await this.spaceId(req);
      if (this.closing && !this.booting) return json({ error: "space_restarting" }, 503);
      url.pathname = url.pathname.slice("/_baskule/agent".length);
      return this.serve(async () => (await this.localAgent()).fetch(new Request(url, req)));
    }
    switch (url.pathname) {
      case "/_baskule/usage-limits-changed":
        if (req.method !== "POST") break;
        this.settings = null;
        if (this.usage) (await this.usage).invalidate(await req.json<UsageLimitSettings>());
        return json({ ok: true });
      case "/_baskule/reconfigure": {
        if (req.method !== "POST") break;
        const previous = this.closing;
        const reconfigured = (async () => {
          await previous;
          if (this.booting) await this.booting.catch(() => null);
          await this.ctx.storage.put("baskule:settingsChanged", true);
          if (!this.server?.activeRuns()) { await this.disposeCurrent(); await this.refreshComputerSkills(); }
          await this.scheduleAlarm();
        })().finally(() => { if (this.closing === reconfigured) this.closing = null; });
        this.closing = reconfigured;
        await reconfigured;
        return json({ ok: true });
      }
      case "/_baskule/push/check": {
        const body = await req.json() as { eventId: string; threadId: string };
        return this.serve(async () => {
          const server = await this.boot(await this.spaceId());
          return json({ current: await server.isPushCurrent(body.eventId, body.threadId) });
        });
      }
      case SPACE_CONTROL.status:
        return json(await this.status());
      case SPACE_CONTROL.revoke:
        if (req.method !== "POST") break;
        return json(await this.revoke((await req.json()) as RevokeRequest));
      case SPACE_STOP_PATH:
        if (req.method !== "POST") break;
        return json(await this.stop());
      case SPACE_DRAIN_PATH:
        if (req.method !== "POST") break;
        for (const socket of this.server?.sockets() ?? []) {
          try { socket.close(1012, "service restart"); }
          catch (error) { console.warn("Could not close a space socket", error); }
        }
        return new Response(null, { status: 204 });
      case SPACE_RECHECK_PATH:
        if (req.method !== "POST") break;
        return json(await this.recheck());
    }
    if (url.pathname.startsWith("/_baskule/")) return json({ error: "not_found" }, 404);
    // T3's MCP credentials live in its memory, so none is valid while T3 is not running: answer the agent's
    // late calls (session teardown, a stale connection) without booting T3, so they cannot keep the space awake.
    if (url.pathname === "/mcp" && !this.server && !this.booting) {
      return json({ error: "invalid_mcp_credential", message: "The space is asleep; MCP credentials expired." }, 401);
    }
    if (!this.server && !this.closing && !req.headers.has("upgrade")) {
      if (!this.booting && url.pathname === "/.well-known/t3/environment" && ["GET", "HEAD"].includes(req.method)) {
        const { readSpaceDescriptor } = await loadBundle();
        return readSpaceDescriptor(req, this.ctx.storage as never, await this.spaceId(req));
      }
      if (url.pathname === "/api/orchestration/shell" && req.method === "GET") {
        const { readSpaceShell } = await loadBundle();
        const response = await readSpaceShell(req, await this.sharedDatabase());
        if (response) return response;
      }
    }
    return this.serve(async () => {
      if (drainingSockets && req.headers.has("upgrade")) return new Response(null, { status: 503 });
      const server = await this.boot(await this.spaceId(req));
      if (drainingSockets && req.headers.has("upgrade")) return new Response(null, { status: 503 });
      return server.fetch(req);
    });
  }

  private isDeleting(): Promise<boolean> {
    return this.deleting ??= this.ctx.storage.get<boolean>(SPACE_DELETING)
      .then(deleting => deleting === true)
      .catch(error => { this.deleting = null; throw error; });
  }

  /** 60 s backstop for revocation (platform/src/shared/recheck.ts); fails open if ControlCell is down. */
  private async recheck(): Promise<{ checked: number; closed: number }> {
    const server = this.server;
    if (!server || server.sockets().length === 0) return { checked: 0, closed: 0 };
    try {
      return await recheckSockets(this.env.CONTROL, await this.spaceId(), [...server.sockets()]);
    } catch (e) {
      console.warn(`recheck: ${e}`);
      return { checked: 0, closed: 0 };
    }
  }

  private async status(): Promise<SpaceStatus> {
    const server = this.server;
    const cached = server ? await this.cacheStatus(server) : await this.ctx.storage.get<CachedStatus>("baskule:status");
    return {
      awake: server !== null,
      sockets: server?.sockets().length ?? 0,
      activeRuns: cached?.activeRuns ?? 0,
      computer: await this.computerStatus(),
    };
  }

  private async computerStatus(): Promise<unknown> {
    if (!this.env.COMPUTERD_URL || !this.env.COMPUTERD_TOKEN) return null;
    // A status-only activation has no in-memory ID yet. Read the durable identity without booting T3.
    const spaceId = this.spaceIdCache ?? await this.ctx.storage.get<string>("baskule:spaceId");
    if (!spaceId) return null;
    try {
      const res = await fetch(`${this.env.COMPUTERD_URL}/v1/spaces/${spaceId}/computer`, {
        headers: { authorization: `Bearer ${this.env.COMPUTERD_TOKEN}` },
        signal: AbortSignal.timeout(1_500),
      });
      return res.ok ? await res.json() : { error: `computerd ${res.status}` };
    } catch (e) {
      return { error: String(e) };
    }
  }

  private async revoke(target: RevokeRequest) {
    // Never boots T3: a cell without T3 running has no socket to close, and every new request
    // is checked again by the Worker.
    if (!this.server || (!target.userId && !target.sessionId)) return { closed: 0, revoked: 0 };
    return this.server.revoke({
      ...(target.userId ? { userId: target.userId } : {}),
      ...(target.sessionId ? { sessionId: target.sessionId } : {}),
    });
  }

  private async stop() {
    const server = this.server;
    const stoppedThreads = server ? await server.stopActiveRuns("Stopped by an administrator.") : 0;
    if (this.agent) await this.agent.stop();
    let computer: unknown = null;
    if (this.env.COMPUTERD_URL && this.env.COMPUTERD_TOKEN) {
      try {
        const spaceId = await this.spaceId();
        const res = await fetch(`${this.env.COMPUTERD_URL}/v1/spaces/${spaceId}/computer/stop`, {
          method: "POST",
          headers: { authorization: `Bearer ${this.env.COMPUTERD_TOKEN}` },
          signal: AbortSignal.timeout(10_000),
        });
        computer = { stopped: res.ok, status: res.status };
      } catch (e) {
        computer = { stopped: false, error: String(e) };
      }
    }
    // Let the cell idle: dispose T3 once its stop commands are persisted.
    if (server) {
      await sleep(500);
      await this.dispose();
    }
    await this.scheduleAlarm();
    return { stoppedThreads, computer };
  }

  /** Wipes the computer (sandbox + volume), then this cell (T3 and Pi); 2xx only when both are done. */
  private async wipe(): Promise<Response> {
    this.deleting = Promise.resolve(true);
    await this.ctx.storage.put(SPACE_DELETING, true);
    await this.ctx.storage.sync();
    if (this.server) await this.server.stopActiveRuns("Space deleted.");
    if (this.agent) await this.agent.stop();
    await this.dispose();
    const spaceId = this.spaceIdCache ?? await this.ctx.storage.get<string>("baskule:spaceId");
    let computer: unknown = null;
    if (spaceId && this.env.COMPUTERD_URL && this.env.COMPUTERD_TOKEN) {
      try {
        const res = await fetch(`${this.env.COMPUTERD_URL}/v1/spaces/${spaceId}/computer/delete`, {
          method: "POST",
          headers: { authorization: `Bearer ${this.env.COMPUTERD_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ confirm: spaceId }),
          signal: AbortSignal.timeout(60_000),
        });
        if (!res.ok) return json({ error: "computer_wipe_failed", status: res.status, message: await res.text() }, 502);
        computer = await res.json();
      } catch (e) {
        return json({ error: "computer_wipe_failed", message: String(e) }, 502);
      }
    }
    if (spaceId) {
      await this.attachmentSweep?.catch(() => {});
      await this.attachmentFiles(await loadBundle(), spaceId).wipe();
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    // Keep stale authorizations from reopening the deleted space while ControlCell removes its rows.
    await this.ctx.storage.put(SPACE_DELETING, true);
    this.spaceIdCache = null;
    return json({ deleted: true, computer });
  }
}
