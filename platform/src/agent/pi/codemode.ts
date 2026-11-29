import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { InlineCodemodeSandbox, type CodemodeTool, type CodemodeWasmModule } from "@earendil-works/pi-codemode/portable";
import { Type } from "typebox";
import { MODEL_ONLY_MCP_PREFIXES } from "./mcp";
import type { Computerd } from "../computerd";
import { clipToolOutput } from "./output";

export function codemodeTools(ctx: Pick<ExtensionToolContext, "tools" | "executeTool">): CodemodeTool[] {
  return ctx.tools.filter(tool => tool.name !== "execute" && !MODEL_ONLY_MCP_PREFIXES.some(prefix => tool.name.startsWith(prefix)))
    .map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: { ...tool.parameters },
      async execute(args, { signal }) {
        const outcome = await ctx.executeTool(tool.name, args, { signal });
        if (outcome.isError) throw new Error(outcome.result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") || "Tool failed");
        return outcome.result.structuredContent ?? outcome.result.content;
      },
    }));
}

export function registerCodeMode(pi: ExtensionAPI, computer: Computerd, loadWasm: () => Promise<CodemodeWasmModule>) {
  pi.registerTool({
    name: "execute",
    label: "Code Mode",
    description: "Run JavaScript in a sandbox. The script is an async function body. Await tools.<name>(args) to call a tool, inspect ALL_TOOLS for available names and descriptions, and use text(value) or return to produce output.",
    parameters: Type.Object({ code: Type.String({ minLength: 1, description: "JavaScript async function body" }) }),
    exposure: "model-only",
    async execute(_id, { code }, signal, _update, ctx) {
      const sandbox = new InlineCodemodeSandbox({
        wasm: await loadWasm(),
        tools: codemodeTools(ctx),
        timeoutMs: 120_000,
        memoryLimitBytes: 32 * 1024 * 1024,
      });
      try {
        const result = await sandbox.execute(code, { signal });
        const output = result.output.flatMap(part => part.type === "text" ? [part.text] : []);
        if (result.ok && result.value !== undefined) output.push(
          typeof result.value === "string" ? result.value : JSON.stringify(result.value),
        );
        if (!result.ok) output.push(result.error.message);
        return {
          content: [
            { type: "text", text: await clipToolOutput(output.join("\n"), computer, signal) },
            ...result.output.filter(part => part.type === "image"),
          ],
          details: { calls: result.calls },
          isError: !result.ok,
        };
      } finally {
        await sandbox.close();
      }
    },
  });
}
