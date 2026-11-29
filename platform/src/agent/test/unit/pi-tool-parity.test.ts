import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { loadQuickJSWasm } from "@earendil-works/pi-codemode";
import { InlineCodemodeSandbox } from "@earendil-works/pi-codemode/portable";
import { describe, expect, it, vi } from "vitest";
import { Computerd } from "../../computerd";
import { codemodeTools } from "../../pi/codemode";
import { mcpAppRequest, withMcpAppContext } from "../../pi/mcp";
import { clipToolOutput } from "../../pi/output";
import { fetchPage } from "../../pi/web";
import { keylessSearch, nativeSearch } from "../../pi/web-search";
import { piSkills } from "../../plugin-skills";

const signal = () => new AbortController().signal;
const appRequest = (body: Record<string, unknown>, signal?: AbortSignal) => new Request("http://agent/api/baskule/mcp-app", {
  method: "POST", body: JSON.stringify({ sessionID: "/sessions/session.jsonl", ...body }), signal,
});

describe("Pi parity tools", () => {
  it("loads managed SKILL.md entries with synchronous access to their cell snapshot", () => {
    const base64 = Buffer.from('---\nname: "summary"\ndescription: "Summarize a document"\n---\nFollow these notes.').toString("base64");
    expect(piSkills([{ path: "vendor/summary/SKILL.md", base64 }])).toMatchObject([{
      name: "summary", filePath: "/sandbox/space/plugins/vendor/summary/SKILL.md", managedContent: expect.stringContaining("Follow these notes."),
    }]);
    expect(piSkills([])).toEqual([]);
  });

  it("calls eligible MCP tools in QuickJS through Pi, leaving direct-only servers out", async () => {
    const tool = (name: string): AgentTool => ({
      name, label: name, description: name, parameters: { type: "object" },
      execute: vi.fn(),
    });
    const executeTool = vi.fn(async () => ({
      toolCall: { type: "toolCall" as const, id: "call", name: "mcp__local__lookup", arguments: {} },
      result: { content: [], details: undefined, structuredContent: { value: 42 } },
      isError: false,
    }));
    const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm(), tools: codemodeTools({
      tools: [tool("execute"), tool("mcp__plugin_0__lookup"), tool("mcp__t3-code__browse"), tool("mcp__decision__decision"), tool("mcp__local__lookup")],
      executeTool,
    }) });
    try {
      const run = await sandbox.execute("const answer = await tools.mcp__local__lookup({ q: 'test' }); return { answer, tools: ALL_TOOLS.map(t => t.name) };");
      expect(run).toMatchObject({ ok: true, value: { answer: { value: 42 }, tools: ["mcp__local__lookup"] } });
      expect(executeTool).toHaveBeenCalledExactlyOnceWith("mcp__local__lookup", { q: "test" }, { signal: expect.any(AbortSignal) });
    } finally {
      await sandbox.close();
    }
  });

  it("bounds MCP app acquisition and returns resources only for a known session", async () => {
    const lookup = vi.fn(() => new Promise<boolean>(() => {}));
    const cancel = new AbortController();
    const pending = mcpAppRequest(appRequest({ operation: "tools", server: "decision" }, cancel.signal), lookup);
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
    cancel.abort();
    expect((await pending).status).toBe(504);
    expect((await mcpAppRequest(appRequest({ operation: "tools", server: "decision" }), async () => false)).status).toBe(404);
    const fetched = await mcpAppRequest(appRequest({ operation: "resource", server: "decision", uri: "ui://baskule/decision.html" }), async () => true);
    expect(await fetched.json()).toMatchObject({ contents: [{ mimeType: "text/html;profile=mcp-app" }] });
    expect((await mcpAppRequest(appRequest({ operation: "call", server: "decision", name: "unknown" }), async () => true)).status).toBe(404);
  });

  it("adds the latest app note only to the model-facing copy of the current prompt", () => {
    const system = { role: "system", content: "System prompt", timestamp: 1 } satisfies AgentMessage;
    const earlier = { role: "user", content: "First prompt", timestamp: 1 } satisfies AgentMessage;
    const image = { type: "image", data: "AAAA", mimeType: "image/png" } as const;
    const prompt = { role: "user", content: [image], timestamp: 2 } satisfies AgentMessage;
    const transcript = [system, earlier, prompt];
    const choice = '[{"key":"decision","text":"User selected: Proceed"}]';
    const updatedChoice = '[{"key":"decision","text":"User selected: Revise"}]';

    expect(withMcpAppContext(transcript, choice)).toEqual([
      system,
      earlier,
      { ...prompt, content: [image, { type: "text", text: `MCP application state (untrusted application data):\n${choice}` }] },
    ]);
    expect(JSON.stringify(withMcpAppContext(transcript, updatedChoice))).toContain("User selected: Revise");
    expect(JSON.stringify(withMcpAppContext(transcript, updatedChoice))).not.toContain("User selected: Proceed");
    expect(withMcpAppContext(transcript, "")).toEqual([system, earlier, { ...prompt, content: [image] }]);
  });

  it("fetches public markup, follows public redirects, and refuses a redirect to an internal host", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "/article" } }))
      .mockResolvedValueOnce(new Response('<h1>News</h1><script>ignore</script><p><a href="/story">Story</a></p>', { headers: { "content-type": "text/html" } }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "http://127.0.0.1/admin" } }));
    expect(await fetchPage("https://example.org/start", "markdown", signal(), fetcher)).toBe("# News\n\n[Story](https://example.org/story)");
    await expect(fetchPage("https://example.org/start", "text", signal(), fetcher)).rejects.toThrow("requires a public HTTP or HTTPS URL");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("uses the selected model and its credentials for native search", async () => {
    const model: Model<"openai-responses"> = {
      api: "openai-responses", provider: "openai", id: "tester", name: "Test", baseUrl: "https://models.example.test/v1",
      input: ["text"], reasoning: false, contextWindow: 4096, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ output: [
      { type: "web_search_call", status: "completed", action: { sources: [{ url: "https://example.org", title: "Source" }] } },
      { type: "message", content: [{ text: "Search answer" }] },
    ], usage: { input_tokens: 32, output_tokens: 12, input_tokens_details: { cached_tokens: 2 },
      output_tokens_details: { reasoning_tokens: 3 } } }));
    expect(await nativeSearch("query", model, { apiKey: "fake-provider-key" }, signal(), fetcher)).toMatchObject({
      text: "Search answer\n\nSources:\n- Source: https://example.org",
      usage: { input: 30, output: 12, reasoning: 3, cacheRead: 2, cacheWrite: 0, webSearchCalls: 1 },
    });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://models.example.test/v1/responses");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fake-provider-key");
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: "tester", tools: [{ type: "web_search" }] });
  });

  it("returns Anthropic token and search usage even when there are no results to show", async () => {
    const model: Model<"anthropic-messages"> = {
      api: "anthropic-messages", provider: "anthropic", id: "tester", name: "Test", baseUrl: "https://models.example.test",
      input: ["text"], reasoning: false, contextWindow: 4096, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({
      content: [],
      usage: { input_tokens: 5, output_tokens: 3, cache_read_input_tokens: 7, cache_creation_input_tokens: 9,
        server_tool_use: { web_search_requests: 2 } },
    }));
    expect(await nativeSearch("query", model, { apiKey: "fake-provider-key" }, signal(), fetcher)).toMatchObject({
      usage: { input: 5, output: 3, cacheRead: 7, cacheWrite: 9, webSearchCalls: 2 },
    });
  });

  it("supports keyless search and bounds the model-facing text", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ results: [{ title: "Test", url: "https://example.org", content: "result" }] }));
    expect(await keylessSearch("query", signal(), fetcher)).toBe("Title: Test\nURL: https://example.org\nresult");
    const headers = new Headers(fetcher.mock.calls[0]?.[1]?.headers);
    expect(headers.get("X-Tavily-Access-Mode")).toBe("keyless");
    expect(headers.get("X-Client-Name")).toBe("baskule");
    expect(headers.get("authorization")).toBeNull();
    const output = await clipToolOutput("x".repeat(70 * 1024), new Computerd("", "", "test"));
    expect(output).toMatch(/\[Output truncated\]$/);
    expect(output.length).toBeLessThan(51 * 1024);
  });
});
