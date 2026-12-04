import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { openPiRpc, origin } from "./pi-rpc-client.mjs";

const space = `pi-${randomUUID()}`;
const timeout = () => AbortSignal.timeout(45_000);
const open = (args) => openPiRpc(space, args);

const chat = client => async (message, expected) => {
  await client.request({ type: "prompt", message });
  await client.next(event => event.type === "agent_settled");
  assert.equal((await client.request({ type: "get_last_assistant_text" })).text, expected);
};

let client;
try {
  client = await open(["--tools", "bash", "--name", "Embedded Pi RPC"]);
  assert.equal((await client.request({ type: "get_available_models" })).models[0].id, "fake-model");
  const selected = await client.request({ type: "set_model", provider: "custom", modelId: "retired-model" });
  assert.equal(selected.id, "fake-model");
  console.log("PASS retired model selection uses the installation model");
  await chat(client)("Hello [[fake:text pi-plain-answer]]", "pi-plain-answer");
  console.log("PASS plain turn");
  await chat(client)(
    'Run this [[fake:tool bash {"command":"printf pi-computerd-output"}]]',
    "Done: bash=pi-computerd-output",
  );
  const tool = await client.next(event => event.type === "tool_execution_end" && event.toolName === "bash");
  assert.equal(tool.isError, false);
  assert.match(JSON.stringify(tool.result.content), /pi-computerd-output/);
  console.log("PASS shell tool through computerd");

  await client.request({ type: "prompt", message: "[[fake:delay 6500]] [[fake:long 5]]" });
  await client.next(event => event.type === "message_update");
  await client.request({ type: "abort" });
  await client.next(event => event.type === "agent_settled");
  assert.equal((await client.request({ type: "get_state" })).isStreaming, false);
  console.log("PASS streaming turn abort after an idle heartbeat");

  const state = await client.request({ type: "get_state" });
  assert.match(state.sessionFile, /\/userdata\/pi\/sessions\/.*\.jsonl$/);
  await client.close();
  client = undefined;
  execFileSync(fileURLToPath(new URL("./devstack.sh", import.meta.url)), ["restart-workerd"], { stdio: "inherit" });
  client = await open(["--session", state.sessionFile, "--no-tools"]);
  const { messages } = await client.request({ type: "get_messages" });
  assert.match(JSON.stringify(messages), /pi-plain-answer/);
  assert.match(JSON.stringify(messages), /pi-computerd-output/);
  await chat(client)("[[fake:text pi-resumed-answer]]", "pi-resumed-answer");
  console.log("PASS restart, resume, and follow-up");

  await client.close();
  client = undefined;
  client = await open(["--fork", state.sessionFile, "--no-tools"]);
  const fork = await client.request({ type: "get_state" });
  assert.notEqual(fork.sessionFile, state.sessionFile);
  assert.equal((await client.request({ type: "get_last_assistant_text" })).text, "pi-resumed-answer");
  console.log("PASS fork retains the transcript in a distinct session");
} finally {
  try { await client?.close(); }
  finally {
    const response = await fetch(`${origin}/space/${space}/_baskule/delete`, { method: "POST", signal: timeout(), headers: { connection: "close" } });
    assert(response.ok, `delete test space: HTTP ${response.status}`);
    await response.body?.cancel();
  }
}
