import type { AgentEnv } from "../config";
import { Computerd } from "../computerd";
import type { PluginCredential, PluginCredentialRequest } from "../../../../app/packages/contracts/src/baskule-plugins";
import { BASKULE_PI_MCP_APP_PATH } from "../../../../app/packages/contracts/src/baskule";
import { PluginMcpProxy } from "../plugin-mcp";
import { piSkills, syncSkills } from "../plugin-skills";
import { persistedT3McpCache, T3McpProxy } from "../t3-mcp";
import type { TurnAuthor } from "../turn-author";
import { mcpAppRequest } from "./mcp";
import type { PiUsageSession, UsageReporter } from "../usage";
import type { PiJobs } from "./extensions/jobs";
import type { PiProcess } from "./coding";
import type { PiLaunch } from "./launch";
import { SessionFiles, type PiSessionFiles } from "./session-files";

// Only the workerd build supplies the embedded Pi modules.
const loadPi = () => import("./coding");
if (typeof __BASKULE_T3_BUILD__ === "string") void loadPi();

const FIRST_HEARTBEAT_MS = 5_000;
const encoder = new TextEncoder();
type Client = {
  readonly close: (scheduleIdle?: boolean) => Promise<void>;
  readonly process: PiProcess;
  readonly stop: () => Promise<void>;
  readonly write: (chunk: Uint8Array) => void;
};

export class PiRuntime {
  private readonly computer: Computerd;
  private readonly clients = new Map<string, Client>();
  private readonly opening = new Map<string, Promise<Response>>();
  private idleDisposal: Promise<void> | undefined;
  private lastActivity = Date.now();
  private readonly dirs = new Map<string, Promise<void>>();
  private skillsReady: Promise<void> | undefined;
  private readonly root: string;
  private readonly plugins: readonly PluginMcpProxy[];
  private readonly t3Cache: ReturnType<typeof persistedT3McpCache>;
  private t3CacheReady?: Promise<void>;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly env: AgentEnv,
    readonly spaceId: string,
    private readonly store: PiSessionFiles,
    private readonly space: { fetch(request: Request): Promise<Response> },
    private readonly waitUntil: (work: Promise<unknown>) => void,
    pluginHost: { control: { fetch(request: Request): Promise<Response> }; author(sessionFile: string): Promise<TurnAuthor | undefined> },
    private readonly usage?: UsageReporter,
    private readonly jobs?: PiJobs,
  ) {
    this.root = `/baskule/spaces/${spaceId}/userdata/pi`;
    this.computer = new Computerd(env.COMPUTERD_URL ?? "", env.COMPUTERD_TOKEN ?? "", spaceId);
    this.t3Cache = persistedT3McpCache(storage);
    this.plugins = (env.PLUGINS?.servers ?? []).map(server => new PluginMcpProxy(server, pluginHost.author, async userId => {
      const response = await pluginHost.control.fetch(new Request("http://control/_baskule/plugin-credential", {
        method: "POST", headers: { "content-type": "application/json", "x-baskule-internal": "1" },
        body: JSON.stringify({ spaceId, pluginId: server.pluginId, serverId: server.serverId, userId } satisfies PluginCredentialRequest),
      }));
      if (!response.ok) throw new Error("Plugin credential unavailable");
      return response.json<PluginCredential>();
    }));
  }

  prepareSkills() {
    if (!this.computer.configured) return Promise.resolve();
    return this.skillsReady ??= (async () => {
      const skills = this.env.PLUGINS?.skills ?? [];
      if (!skills.length && !await this.storage.get("baskule:plugin-skills")) return;
      await syncSkills(this.computer, skills);
      await this.storage.put("baskule:plugin-skills", skills.length > 0);
    })().catch(error => {
      this.skillsReady = undefined;
      throw error;
    });
  }

  private prepare(cwd: string) {
    if (!this.computer.configured) throw new Error("The space computer is unavailable");
    if (cwd !== "/sandbox/space" && !cwd.startsWith("/sandbox/space/")) throw new Error("Invalid computer workspace");
    let ready = this.dirs.get(cwd);
    if (!ready) {
      ready = (async () => {
        await this.prepareSkills();
        const result = await this.computer.run(["mkdir", "-p", "--", cwd]);
        if (result.code !== 0) throw new Error(result.error ?? result.stderr);
      })().catch(error => { this.dirs.delete(cwd); throw error; });
      this.dirs.set(cwd, ready);
    }
    return ready;
  }

  async fetch(request: Request) {
    const pathname = new URL(request.url).pathname;
    if (pathname === BASKULE_PI_MCP_APP_PATH && request.method === "POST") {
      return mcpAppRequest(request, async sessionFile =>
        sessionFile.startsWith(`${this.root}/sessions/`) &&
        !sessionFile.split("/").includes("..") &&
        sessionFile.endsWith(".jsonl") &&
        (await this.store.read(sessionFile)) !== undefined);
    }
    const [, path, id] = pathname.split("/");
    if (path !== "pi" || !id) return new Response(null, { status: 404 });
    this.lastActivity = Date.now();

    if (request.method === "POST" && !this.clients.has(id)) {
      const launch = await request.json<PiLaunch>();
      await this.idleDisposal;
      if (this.opening.has(id) || this.clients.has(id)) return new Response("Pi process already exists", { status: 409 });
      if (launch.args.length === 1 && launch.args[0] === "--version") return this.result("1.7.0\n");
      if (launch.args[0] === "auth" && launch.args[1] === "check") {
        const configured = this.env.AI?.providerId === launch.args[launch.args.indexOf("--provider") + 1];
        return this.result(JSON.stringify(configured
          ? { status: "authenticated" }
          : { status: "unauthenticated", reason: "credentials_not_configured" }), configured ? 0 : 1);
      }
      const pending = this.open(id, launch).catch(error => {
        console.warn("Pi process startup failed", error instanceof Error ? error.message : String(error));
        return new Response("Pi process could not start", { status: 502 });
      });
      this.opening.set(id, pending);
      try { return await pending; }
      finally { this.opening.delete(id); }
    }

    const client = this.clients.get(id);
    if (!client) return new Response(null, { status: 404 });
    if (request.method === "PUT") {
      if (request.body) {
        for await (const chunk of request.body) client.write(chunk);
      }
    } else if (request.method === "DELETE") {
      await client.close();
    } else return new Response(null, { status: 405 });
    return new Response(null, { status: 204 });
  }

  private result(text: string, code = 0) {
    return new Response(text, { headers: { "x-pi-exit-code": String(code) } });
  }

  private async open(id: string, launch: PiLaunch) {
    const { openPi } = await loadPi();
    const files = new SessionFiles(this.store, this.root);
    let sink!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    let output = Promise.resolve();
    let input = Promise.resolve();
    let cancellation = new AbortController();
    let buffered = "";
    const decoder = new TextDecoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) { sink = controller; },
      cancel: () => { this.waitUntil(close().catch(() => {})); },
    });
    const write = (line: string, session?: PiUsageSession) => {
      // Pi emits message_end immediately before appending the message in the same callback.
      const persisted = Promise.resolve().then(() => files.flush());
      void persisted.catch(() => {});
      output = output.then(async () => {
        await persisted;
        if (session && this.usage) {
          await this.usage.capture(session.id).catch(error => console.warn("Pi usage capture failed", error));
          this.waitUntil(this.usage.flush().catch(error => console.warn("Pi usage flush failed", error)));
        }
        if (!closed) sink.enqueue(encoder.encode(line));
      });
      void output.catch(error => {
        if (!closed) sink.error(error);
        this.waitUntil(close().catch(() => {}));
      });
    };
    const endpoint = launch.env.T3_MCP_URL;
    const token = launch.env.T3_MCP_BEARER_TOKEN;
    let mcpFetch = fetch;
    if (token && endpoint === `http://baskule-space.internal/${encodeURIComponent(this.spaceId)}/mcp`) {
      await (this.t3CacheReady ??= this.t3Cache.load().catch(() => { this.t3CacheReady = undefined; }));
      const proxy = new T3McpProxy({ url: "http://space/mcp", headers: {
        authorization: token.startsWith("Bearer ") ? token : `Bearer ${token}`,
        "x-baskule-base": `/s/${this.spaceId}`,
      } }, this.t3Cache, undefined, (input, init) => this.space.fetch(new Request(input, init)));
      mcpFetch = (input, init) => {
        const request = new Request(input, init);
        return request.url === endpoint ? proxy.handler(request) : fetch(request);
      };
    }
    const process = await openPi({
      launch, ai: this.env.AI, computer: this.computer, files, mcpFetch,
      skills: piSkills(this.env.PLUGINS?.skills ?? []), plugins: this.plugins,
      usage: this.usage, jobs: this.jobs,
      prepare: cwd => this.prepare(cwd), sessionDir: `${this.root}/sessions`, write,
    });
    const release = () => {
      if (closed) return;
      closed = true;
      cancellation.abort();
      this.clients.delete(id);
      try { sink.close(); } catch {}
    };
    const close = async (scheduleIdle = true) => {
      if (closed) return;
      release();
      try { await process.abort(); }
      finally {
        try {
          await input;
          await process.close();
          await files.flush();
          await output.catch(() => {});
        } finally {
          if (scheduleIdle && this.plugins.length && !this.clients.size) {
            await this.storage.setAlarm(Math.max(Date.now() + 1, this.lastActivity + this.idleMs));
          }
        }
      }
    };
    this.clients.set(id, {
      close, process,
      stop: () => {
        cancellation.abort();
        cancellation = new AbortController();
        return process.abort();
      },
      write: chunk => {
        const lines = (buffered + decoder.decode(chunk, { stream: true })).split("\n");
        buffered = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          let command: { id?: string; type?: string } | undefined;
          try { command = JSON.parse(line) ?? undefined; } catch {}
          if (command?.type === "abort") {
            cancellation.abort();
            cancellation = new AbortController();
          }
          const { signal } = cancellation;
          input = input.then(async () => {
            if (closed) return;
            try { await process.write(line, signal); }
            catch (error) {
              write(JSON.stringify({
                type: "response", id: command?.id, command: command?.type ?? "parse", success: false,
                error: error instanceof Error ? error.message : String(error),
              }) + "\n");
            }
          }).catch(error => {
            if (!closed) console.warn("Pi stdin failed", error);
          });
          this.waitUntil(input);
        }
      },
    });
    // Let SpaceCell cache and rearm an active run even if the opening socket stays idle.
    await this.storage.setAlarm(Date.now() + FIRST_HEARTBEAT_MS);
    sink.enqueue(encoder.encode("\n"));
    return new Response(body, { headers: { "content-type": "application/x-ndjson" } });
  }

  private get idleMs() { return Number(this.env.BASKULE_AGENT_IDLE_S ?? 300) * 1000; }

  active() {
    return this.opening.size > 0 || [...this.clients.values()].some(client => client.process.active);
  }

  async alarm() {
    if (this.clients.size || !this.plugins.length) return;
    const deadline = this.lastActivity + this.idleMs;
    const now = Date.now();
    if (this.opening.size || now < deadline) {
      await this.storage.setAlarm(Math.max(deadline, now + 1_000));
      return;
    }
    const pending = this.dispose();
    this.idleDisposal = pending;
    try { await pending; }
    finally { this.idleDisposal = undefined; }
  }

  async stop() {
    await Promise.all([...this.clients.values()].map(client => client.stop()));
  }

  async dispose() {
    await Promise.all(this.opening.values());
    const results = await Promise.allSettled([...this.clients.values()].map(client => client.close(false)));
    await Promise.all(this.plugins.map(proxy => proxy.close()));
    for (const result of results) {
      if (result.status === "rejected") console.warn("Pi process close failed", result.reason);
    }
  }
}
