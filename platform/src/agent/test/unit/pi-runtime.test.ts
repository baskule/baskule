import { describe, expect, it, vi } from "vitest";
import type { AgentEnv } from "../../config";
import { PluginMcpProxy } from "../../plugin-mcp";
import { PiRuntime } from "../../pi/runtime";
import { openPi } from "../../pi/coding";
import { SessionFiles } from "../../pi/session-files";

vi.mock("../../pi/coding", () => ({ openPi: vi.fn() }));

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};

function setup(write: Awaited<ReturnType<typeof openPi>>["write"], options?: {
  store?: ConstructorParameters<typeof PiRuntime>[3];
  env?: AgentEnv;
}) {
  const store = options?.store ?? { read: async () => undefined, write: async () => {}, append: async () => {} };
  const waiters: Promise<unknown>[] = [];
  vi.mocked(openPi).mockResolvedValue({
    active: false, write, abort: async () => {}, close: async () => {},
  });
  const runtime = new PiRuntime({ setAlarm: async () => {} } as never, options?.env ?? { AI: null },
    "test", store, { fetch: async () => new Response() },
    work => waiters.push(work),
    { control: { fetch: async () => new Response() }, author: async () => undefined },
  );
  const request = (id: string, method: string, body?: string) =>
    runtime.fetch(new Request(`http://agent/pi/${id}`, { method, body }));
  return {
    runtime,
    open: (id = "process") => request(id, "POST", JSON.stringify({ args: [], env: {} })),
    send: (commands: string, id = "process") => request(id, "PUT", commands),
    close: (id = "process") => request(id, "DELETE"),
    drain: () => Promise.all(waiters.slice(1)),
  };
}

describe("Pi virtual stdin and stdout", () => {
  it("admits steering after the earlier prompt even when its preflight is pending", async () => {
    const entered = deferred();
    const checked = deferred();
    const dispatched: string[] = [];
    const h = setup(async line => {
      if (line.includes("prompt")) { entered.resolve(); await checked.promise; }
      dispatched.push(JSON.parse(line).type);
    });
    try {
      await h.open();
      await h.send('{"type":"prompt"}\n{"type":"steer"}\n');
      await entered.promise;
      checked.resolve();
      await h.drain();
      expect(dispatched).toEqual(["prompt", "steer"]);
    } finally { await h.runtime.dispose(); }
  });

  it("returns a command failure by id and accepts a later command", async () => {
    const failed = deferred();
    const h = setup(async line => {
      if (line.includes("switch_session")) {
        failed.resolve();
        throw new Error("session unavailable");
      }
    });
    try {
      const stdout = (await h.open()).body!.getReader();
      await stdout.read();
      await h.send('{"id":"bad","type":"switch_session"}\n');
      await failed.promise;
      await h.drain();
      const output = await stdout.read();
      expect(output.done ? undefined : JSON.parse(new TextDecoder().decode(output.value))).toEqual({
        type: "response", id: "bad", command: "switch_session", success: false, error: "session unavailable",
      });
      expect((await h.send('{"id":"next","type":"get_state"}\n')).status).toBe(204);
    } finally { await h.runtime.dispose(); }
  });

  it("does not dispatch a prompt cancelled during preflight", async () => {
    const entered = deferred();
    const checked = deferred();
    const dispatched: string[] = [];
    const h = setup(async (line: string, signal?: AbortSignal) => {
      if (line.includes("prompt")) { entered.resolve(); await checked.promise; }
      if (!signal?.aborted) dispatched.push(JSON.parse(line).type);
    });
    try {
      await h.open();
      await h.send('{"type":"prompt"}\n');
      await entered.promise;
      await h.send('{"type":"abort"}\n');
      checked.resolve();
      await h.drain();
      expect(dispatched).toEqual(["abort"]);
    } finally { await h.runtime.dispose(); }
  });

  it("holds message_end until the corresponding session append is durable", async () => {
    const writing = deferred();
    const persisted = deferred();
    const append = async () => { writing.resolve(); await persisted.promise; };
    const h = setup(async () => {}, { store: { read: async () => undefined, write: append, append } });
    try {
      const stdout = (await h.open()).body!.getReader();
      await stdout.read();
      const { files, write } = vi.mocked(openPi).mock.calls.at(-1)![0];
      const received = vi.fn();
      const message = stdout.read().then(received);
      write('{"type":"message_end"}\n');
      files.appendFileSync("/baskule/spaces/test/userdata/pi/sessions/chat.jsonl", "{}\n");
      await writing.promise;
      await new Promise<void>(resolve => setImmediate(resolve));
      const wasDurable = received.mock.calls.length === 0;
      persisted.resolve();
      await message;
      expect(wasDurable).toBe(true);
    } finally { await h.runtime.dispose(); }
  });

  it("opens a new session after idle cleanup", async () => {
    const pluginClosing = deferred();
    const cleanup = deferred();
    const proxy = vi.spyOn(PluginMcpProxy.prototype, "close").mockImplementationOnce(async () => {
      pluginClosing.resolve();
      await cleanup.promise;
    });
    const h = setup(vi.fn(async () => {}), { env: {
      AI: null,
      BASKULE_AGENT_IDLE_S: "0",
      PLUGINS: { servers: [{ pluginId: "test", serverId: "test", name: "test", displayName: "Test", listAs: null }], skills: [] },
    } });
    try {
      await h.open();
      await h.close();
      const alarm = h.runtime.alarm();
      await pluginClosing.promise;
      const reopened = h.open("replacement");
      await new Promise<void>(resolve => setImmediate(resolve));
      cleanup.resolve();
      await alarm;
      expect((await reopened).status).toBe(200);
      expect((await h.send('{"type":"get_state"}\n', "replacement")).status).toBe(204);
    } finally { await h.runtime.dispose(); proxy.mockRestore(); }
  });
});

it("reloads another process's entries and appends without replacing them", async () => {
  const path = "/space/sessions/chat.jsonl";
  let stored: Uint8Array | undefined;
  const write = vi.fn(async (_: string, bytes: Uint8Array) => { stored = bytes; });
  const append = vi.fn(async (_: string, data: Uint8Array) => { stored = Buffer.concat([stored ?? Buffer.alloc(0), data]); });
  const store = { read: async () => stored, write, append };
  const first = new SessionFiles(store, "/space");
  const second = new SessionFiles(store, "/space");
  first.appendFileSync(path, "header\n");
  await first.flush();
  await second.load(path);
  first.appendFileSync(path, "from-first\n");
  await first.flush();
  await second.load(path);
  const buffer = Buffer.alloc(second.statSync(path).size);
  const fd = second.openSync(path, "r");
  second.readSync(fd, buffer, 0, buffer.length, null);
  second.closeSync(fd);
  second.appendFileSync(path, "from-second\n");
  await second.flush();
  expect(buffer.toString()).toBe("header\nfrom-first\n");
  expect(Buffer.from(stored ?? []).toString()).toBe("header\nfrom-first\nfrom-second\n");
  expect(write).not.toHaveBeenCalled();
});
