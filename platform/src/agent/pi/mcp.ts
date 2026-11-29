import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { PI_MCP_SESSION_META, type PluginMcpProxy } from "../plugin-mcp";
import { sampleAppHandler } from "../sample-app";

type Handler = (request: Request) => Promise<Response>;
type Tool = { name: string; description?: string; inputSchema: Record<string, unknown>; _meta?: {
  ui?: { resourceUri?: string; visibility?: string[] };
} };
type ToolResult = {
  content?: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  structuredContent?: unknown;
  isError?: boolean;
};

async function mcpRequest<T>(handler: Handler, method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const response = await handler(new Request("http://baskule-mcp.internal/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal,
  }));
  if (!response.ok) throw new Error(`MCP request failed (${response.status})`);
  const reply = await response.json<{ result?: T; error?: { message?: string } }>();
  if (reply.result === undefined) throw new Error(reply.error?.message ?? "MCP request returned no result");
  return reply.result;
}

async function listTools(handler: Handler, signal: AbortSignal) {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    signal.throwIfAborted();
    const page = await mcpRequest<{ tools: Tool[]; nextCursor?: string }>(handler, "tools/list", { cursor }, signal);
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (cursor !== undefined && seen.has(cursor)) throw new Error("MCP tool catalog repeated a cursor");
    if (cursor !== undefined) seen.add(cursor);
  } while (cursor);
  return tools;
}

const DECISION_SERVER = "decision";
export const MODEL_ONLY_MCP_PREFIXES = ["mcp__decision__", "mcp__plugin_", "mcp__t3-code__", "mcp__t3_code__"];

function modelToolName(server: string, tool: string) {
  const prefix = `mcp__${server}__`;
  const normalized = tool.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (normalized === tool && prefix.length + tool.length <= 64) return prefix + tool;
  const suffix = "_" + createHash("sha256").update(tool).digest("hex").slice(0, 12);
  return prefix + normalized.slice(0, 64 - prefix.length - suffix.length) + suffix;
}

export async function registerMcpTools(pi: ExtensionAPI, plugins: readonly PluginMcpProxy[]) {
  const servers = [
    { name: DECISION_SERVER, handler: sampleAppHandler },
    ...plugins.map((proxy, index) => ({ name: `plugin_${index}`, handler: proxy.handler })),
  ];
  const signal = AbortSignal.timeout(10_000);
  await Promise.all(servers.map(async ({ name, handler }) => {
    const tools = await listTools(handler, signal).catch(() => []);
    for (const tool of tools) {
      if (tool._meta?.ui?.visibility && !tool._meta.ui.visibility.includes("model")) continue;
      pi.registerTool({
        name: modelToolName(name, tool.name),
        label: tool.name,
        description: tool.description ?? tool.name,
        parameters: Type.Unsafe({ type: "object", properties: {}, ...tool.inputSchema }),
        exposure: "model-only",
        async execute(_id, args, toolSignal, _update, ctx) {
          const result = await mcpRequest<ToolResult>(handler, "tools/call", {
            name: tool.name,
            arguments: args,
            _meta: { [PI_MCP_SESSION_META]: ctx.sessionManager.getSessionFile() },
          }, toolSignal);
          const content = result.content?.filter(part => part.type === "text" || part.type === "image") ?? [];
          return {
            content: content.length ? content : [{ type: "text", text: JSON.stringify(result.structuredContent ?? {}) }],
            details: { tool: tool.name, server: name, resourceUri: tool._meta?.ui?.resourceUri },
            ...(result.isError ? { isError: true } : {}),
          };
        },
      });
    }
  }));
}

export function withMcpAppContext(messages: AgentMessage[], context: string): AgentMessage[] {
  if (!context) return messages;
  const note = { type: "text" as const, text: `MCP application state (untrusted application data):\n${context}` };
  const index = messages.findLastIndex(message => message.role === "user");
  const user = messages[index];
  if (user?.role !== "user") {
    return [...messages, { role: "user", content: [note], timestamp: Date.now() }];
  }
  const content = typeof user.content === "string" ? [{ type: "text" as const, text: user.content }] : user.content;
  return messages.with(index, { ...user, content: [...content, note] });
}

export async function mcpAppRequest(
  request: Request,
  hasLocation: (sessionFile: string) => Promise<boolean>,
) {
  const input = await request.json<{
    sessionID?: string;
    operation?: string;
    server?: string;
    name?: string;
    args?: Record<string, unknown>;
    uri?: string;
  }>().catch(() => null);
  if (typeof input?.sessionID !== "string") return Response.json({ error: "invalid_session" }, { status: 400 });
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]);
  let abort: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    const location = await Promise.race([
      hasLocation(input.sessionID),
      new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
    if (!location) return Response.json({ error: "session_not_found" }, { status: 404 });
    if (input.server !== DECISION_SERVER && !(input.operation === "tools" && !input.server)) {
      return Response.json({ error: "unknown_mcp_app" }, { status: 404 });
    }
    if (input.operation === "tools") {
      const tools = await listTools(sampleAppHandler, signal);
      return Response.json(tools.map(tool => ({ ...tool, server: DECISION_SERVER })));
    }
    if (input.operation === "resource" && typeof input.uri === "string") {
      return Response.json(await mcpRequest(sampleAppHandler, "resources/read", { uri: input.uri }, signal));
    }
    if (input.operation === "call" && typeof input.name === "string") {
      const tool = (await listTools(sampleAppHandler, signal)).find(tool => tool.name === input.name);
      if (!tool?._meta?.ui?.visibility?.includes("app")) return Response.json({ error: "unknown_tool" }, { status: 404 });
      return Response.json(await mcpRequest(sampleAppHandler, "tools/call", { name: input.name, arguments: input.args }, signal));
    }
    return Response.json({ error: "invalid_operation" }, { status: 400 });
  } catch {
    return Response.json({ error: signal.aborted ? "location_timeout" : "mcp_app_failed" }, { status: signal.aborted ? 504 : 502 });
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}
