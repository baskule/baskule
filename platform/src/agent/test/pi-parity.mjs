import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { RpcClient, waitFor } from "../../space/test/rpc-client.mjs";
import { openPiRpc, origin } from "./pi-rpc-client.mjs";

const space = `pi-tools-${randomUUID()}`;
const isolated = `pi-empty-${randomUUID()}`;
const signal = () => AbortSignal.timeout(75_000);
const post = (path, body) => fetch(origin + path, {
  method: "POST", headers: { "content-type": "application/json", connection: "close" },
  body: JSON.stringify(body), signal: signal(),
});
const prompt = async (client, tool, args, expected) => {
  await client.request({ type: "prompt", message: `[[fake:tool ${tool} ${JSON.stringify(args)}]]` });
  await client.next(event => event.type === "agent_settled");
  const end = await client.next(event => event.type === "tool_execution_end" && event.toolName === tool);
  assert.equal(end.isError, false, JSON.stringify(end.result?.content));
  assert.match(JSON.stringify(end.result.content), expected);
};

const users = ["alice", "bob"].map(userId => ({
  userId, name: userId, email: `${userId}@example.test`, role: "member", sessionId: `fixture-${userId}`, spaceRole: "owner",
}));
const skills = [{ path: "fixture/parity/SKILL.md", base64: Buffer.from(
  '---\nname: "parity"\ndescription: "Pi managed skill test"\n---\nSkill manifest loaded. [[fake:text managed-skill-proof]]',
).toString("base64") }, {
  path: "fixture/parity/guide.txt", base64: Buffer.from("managed-skill-asset").toString("base64"),
}];
const servers = [{ pluginId: "pi-parity-vendor", serverId: "mcp", name: "vendor", displayName: "Vendor", listAs: "alice" }];
let rpc, empty, alice, bob;

const launch = async (client, text) => {
  const { projectId } = await client.ok("projects.ensureScratch", {});
  const { threadId } = await client.ok("orchestration.launchThread", {
    commandId: randomUUID(), projectId, title: "Pi parity test",
    modelSelection: { instanceId: "pi", model: "custom/fake-model" },
    runtimeMode: "full-access", interactionMode: "default", workspaceStrategy: { type: "root" },
    initialMessage: { text, attachments: [] },
  });
  return threadId;
};

const projection = async (client, threadId) => {
  const response = await client.ok("orchestration.getThreadProjection", { threadId });
  return response.projection ?? response;
};

const awaitText = (client, threadId, text) => waitFor(text, async () => {
  const result = await projection(client, threadId);
  const answer = result.messages?.find(message => message.role === "assistant" && message.text?.includes(text));
  return answer ? result : undefined;
}, 30_000);

try {
  assert.equal((await post("/_test/plugins", { spaceId: space, plugins: { skills, servers } })).status, 200);
  rpc = await openPiRpc(space);
  empty = await openPiRpc(isolated);

  const commands = await rpc.request({ type: "get_commands" });
  assert(commands.commands.some(command => command.name === "skill:parity"));
  assert(!(await empty.request({ type: "get_commands" })).commands.some(command => command.name === "skill:parity"));
  await rpc.request({ type: "prompt", message: "/skill:parity" });
  await rpc.next(event => event.type === "agent_settled");
  assert.equal((await rpc.request({ type: "get_last_assistant_text" })).text, "managed-skill-proof");
  await prompt(rpc, "read", { path: "/sandbox/space/plugins/fixture/parity/guide.txt" }, /managed-skill-asset/);
  console.log("PASS managed skill catalog, /skill: expansion, and computer assets with space isolation");

  await prompt(rpc, "execute", { code: "return 6 * 7;" }, /42/);
  await prompt(rpc, "execute", { code: "return ALL_TOOLS.some(tool => tool.name.includes('plugin')); " }, /false/);
  await prompt(rpc, "execute", { code: "const r = await tools.bash({ command: 'printf nested-pi-call' }); return JSON.stringify(r);" }, /nested-pi-call/);
  console.log("PASS QuickJS execution, nested Pi tool execution, and direct-only MCP filtering");

  await prompt(rpc, "mcp__decision__decision", { question: "Proceed with the test?" }, /Proceed with the test/);
  const sessionID = (await rpc.request({ type: "get_state" })).sessionFile;
  const app = (operation, server, extra = {}) => post(`/a/${space}/api/baskule/mcp-app`, { sessionID, operation, server, ...extra });
  assert.equal((await app("tools", "decision")).status, 200);
  const uri = "ui://baskule/decision.html";
  const resource = await (await app("resource", "decision", { uri })).json();
  assert.match(resource.contents[0].text, /Baskule decision/);
  const choice = await (await app("call", "decision", { name: "choose", args: { choice: "Revise" } })).json();
  assert.equal(choice.content[0].text, "User selected: Revise");
  assert.equal((await app("resource", "plugin_0", { uri })).status, 404);
  assert.equal((await post(`/a/${isolated}/api/baskule/mcp-app`, { sessionID, operation: "tools", server: "decision" })).status, 404);
  console.log("PASS decision tool, MCP app resource, app-only callback, and session isolation");

  [alice, bob] = await Promise.all(users.map(user => RpcClient.open(origin, space, user)));
  const lookup = "Use the plugin [[fake:tool mcp__plugin_0__lookup {}]]";
  const [a, b] = await Promise.all([launch(alice, lookup), launch(bob, lookup)]);
  await Promise.all([awaitText(alice, a, "pi-plugin-alice"), awaitText(bob, b, "pi-plugin-bob")]);
  console.log("PASS two simultaneous plugin turns use their own ControlCell credentials");

  const skillChip = await launch(alice, "Consult $parity");
  await awaitText(alice, skillChip, "managed-skill-proof");
  console.log("PASS T3 skill chip expands from the managed manifest");

  const decision = await launch(alice, '[[fake:tool mcp__decision__decision {"question":"A decision in the app?"}]]');
  await awaitText(alice, decision, "A decision in the app?");
  const appItem = await waitFor("renderable decision turn item", async () => {
    const result = await projection(alice, decision);
    return result.turnItems?.find(item => item.output?.t3McpApp);
  }, 15_000);
  assert.equal(appItem.output.t3McpApp.resourceUri, uri);
  const target = { threadId: decision, itemId: appItem.id };
  assert.equal((await alice.ok("mcpApps.toolInfo", { ...target, name: "choose" })).callable, true);
  assert.equal((await alice.ok("mcpApps.callTool", { ...target, name: "choose", arguments: { choice: "Proceed" } })).content[0].text, "User selected: Proceed");
  console.log("PASS app adapter snapshots the decision card and routes user callbacks");

  const t3 = await launch(alice, '[[fake:tool mcp__t3-code__orchestrator_capabilities {}]]');
  const t3Item = await waitFor("T3 MCP capability tool", async () => {
    const result = await projection(alice, t3);
    return result.turnItems?.find(item => item.toolName === "mcp__t3-code__orchestrator_capabilities" && item.status !== "running");
  }, 20_000);
  assert.equal(t3Item.status, "completed", JSON.stringify(t3Item.output));
  console.log("PASS T3 MCP tool is called through the cached per-chat bridge");

  await prompt(rpc, "webfetch", { url: "https://example.com/" }, /Example Domain/);
  console.log("PASS public web fetch through the fake-model turn");
  await prompt(rpc, "websearch", { query: "IANA example domains documentation" }, /example/i);
  console.log("PASS keyless web search through the fake-model turn");
} finally {
  alice?.close();
  bob?.close();
  await Promise.allSettled([rpc?.close(), empty?.close()]);
  await Promise.all([space, isolated].map(id => post(`/space/${id}/_baskule/delete`)));
}
