import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export const origin = `http://127.0.0.1:${process.env.AGENT_PORT_BASE ?? 47650}`;
const timeout = () => AbortSignal.timeout(45_000);
let nextId = 0;

export async function openPiRpc(space, args = [], cwd = "/sandbox/space/chats/pi-rpc") {
  const base = `${origin}/a/${space}/pi`;
  const url = `${base}/${randomUUID()}`;
  const response = await fetch(url, {
    method: "POST", signal: timeout(), headers: { connection: "close" },
    body: JSON.stringify({ args: ["--mode", "rpc", "--offline", ...args], cwd, env: {} }),
  });
  assert(response.ok, `open RPC: HTTP ${response.status}: ${response.ok ? "" : await response.text()}`);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const messages = [];
  const send = async command => {
    const id = String(nextId++);
    const result = await fetch(url, {
      method: "PUT", signal: timeout(), headers: { connection: "close" }, body: JSON.stringify({ id, ...command }) + "\n",
    });
    assert.equal(result.status, 204);
    return id;
  };
  const next = async predicate => {
    for (;;) {
      const index = messages.findIndex(predicate);
      if (index !== -1) return messages.splice(index, 1)[0];
      while (buffer.includes("\n")) {
        const end = buffer.indexOf("\n");
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        const record = JSON.parse(line);
        if (predicate(record)) return record;
        messages.push(record);
      }
      const { value, done } = await reader.read();
      assert(!done, "Pi closed before the expected event");
      buffer += value;
    }
  };
  return {
    next,
    async request(command) {
      const id = await send(command);
      const reply = await next(event => event.type === "response" && event.id === id);
      assert(reply.success, `${command.type}: ${reply.error}`);
      return reply.data;
    },
    async close() {
      const response = await fetch(url, { method: "DELETE", signal: timeout(), headers: { connection: "close" } });
      assert.equal(response.status, 204);
      await reader.cancel();
    },
  };
}
