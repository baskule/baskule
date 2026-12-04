import { calculateCost, type Api, type Model, type ModelAuth, type Usage } from "@earendil-works/pi-ai";
import { connectMcp } from "../../shared/plugin-outbound";

// Provider request shapes adapted from pi-web-search 1.7.0. See THIRD_PARTY_NOTICES.md.
type Source = { url?: string; title?: string };
type OpenAIResponse = {
  output?: { type: string; status?: string; content?: { text?: string; annotations?: Source[] }[]; action?: { sources?: Source[] } }[];
  usage?: {
    input_tokens: number; output_tokens: number;
    input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
    output_tokens_details?: { reasoning_tokens?: number };
  };
};
type AnthropicResponse = {
  content?: { type: string; text?: string; citations?: Source[]; content?: Source[] }[];
  usage?: {
    input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number;
    server_tool_use?: { web_search_requests?: number };
  };
};

export type NativeSearchUsage = Usage & { webSearchCalls: number };

function searchUsage(model: Model<Api>, tokens: Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite" | "reasoning">, webSearchCalls: number): NativeSearchUsage {
  const usage = {
    ...tokens, webSearchCalls,
    totalTokens: tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  calculateCost(model, usage);
  return usage;
}

function withSources(text: string, sources: Source[]) {
  const unique = new Map(sources.flatMap(source => source.url ? [[source.url, source.title || source.url]] : []));
  const links = [...unique].map(([url, title]) => `- ${title}: ${url}`);
  return [text, links.length ? `Sources:\n${links.join("\n")}` : ""].filter(Boolean).join("\n\n");
}

export async function nativeSearch(query: string, model: Model<Api>, auth: ModelAuth, signal: AbortSignal, fetcher: typeof fetch = fetch) {
  const base = (auth.baseUrl ?? model.baseUrl).replace(/\/+$/, "");
  const headers = new Headers({ ...model.headers, ...auth.headers, "content-type": "application/json" });
  if (model.api === "openai-responses") {
    if (auth.apiKey && !headers.has("authorization")) headers.set("authorization", `Bearer ${auth.apiKey}`);
    const response = await fetcher(`${base}/responses`, {
      method: "POST", headers, signal, redirect: "manual",
      body: JSON.stringify({ model: model.id, input: query, tools: [{ type: "web_search" }], tool_choice: "required", include: ["web_search_call.action.sources"], store: false }),
    });
    if (!response.ok) throw new Error(`Native web search failed (${response.status})`);
    const { output = [], usage } = await response.json<OpenAIResponse>();
    const searches = output.filter(item => item.type === "web_search_call");
    const content = output.flatMap(item => item.content ?? []);
    const cacheRead = usage?.input_tokens_details?.cached_tokens ?? 0;
    const cacheWrite = usage?.input_tokens_details?.cache_write_tokens ?? 0;
    const webSearchCalls = searches.filter(item => item.status === "completed").length;
    return {
      text: searches.length ? withSources(content.flatMap(part => part.text ?? []).join("\n"), [
        ...content.flatMap(part => part.annotations ?? []),
        ...searches.flatMap(item => item.action?.sources ?? []),
      ]) : undefined,
      usage: usage || webSearchCalls ? searchUsage(model, {
        input: Math.max(0, (usage?.input_tokens ?? 0) - cacheRead - cacheWrite),
        output: usage?.output_tokens ?? 0, cacheRead, cacheWrite,
        reasoning: usage?.output_tokens_details?.reasoning_tokens,
      }, webSearchCalls) : undefined,
    };
  }
  if (model.api === "anthropic-messages") {
    headers.set("anthropic-version", "2023-06-01");
    if (auth.apiKey && !headers.has("x-api-key")) headers.set("x-api-key", auth.apiKey);
    const response = await fetcher(`${base}${base.endsWith("/v1") ? "" : "/v1"}/messages`, {
      method: "POST", headers, signal, redirect: "manual",
      body: JSON.stringify({
        model: model.id, max_tokens: Math.min(8192, model.maxTokens), messages: [{ role: "user", content: query }],
        tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 10, allowed_callers: ["direct"] }],
      }),
    });
    if (!response.ok) throw new Error(`Native web search failed (${response.status})`);
    const { content = [], usage } = await response.json<AnthropicResponse>();
    const sources = content.flatMap(part => [
      ...(part.type === "web_search_tool_result" && Array.isArray(part.content) ? part.content : []),
      ...(part.citations ?? []),
    ]);
    return {
      text: sources.length ? withSources(content.flatMap(part => part.text ?? []).join("\n"), sources) : undefined,
      usage: usage && searchUsage(model, {
        input: usage.input_tokens, output: usage.output_tokens,
        cacheRead: usage.cache_read_input_tokens ?? 0, cacheWrite: usage.cache_creation_input_tokens ?? 0,
      }, usage.server_tool_use?.web_search_requests ?? 0),
    };
  }
}

export async function keylessSearch(query: string, signal: AbortSignal, fetcher: typeof fetch = fetch) {
  const response = await fetcher("https://api.tavily.com/search", {
    method: "POST", signal, redirect: "manual",
    headers: { "content-type": "application/json", "X-Tavily-Access-Mode": "keyless", "X-Client-Name": "baskule" },
    body: JSON.stringify({ query, search_depth: "basic", chunks_per_source: 3, max_results: 8 }),
  }).catch(() => undefined);
  if (response?.ok) {
    const body = await response.json<{ results: (Source & { content?: string })[] }>();
    return body.results.map(result => `Title: ${result.title ?? ""}\nURL: ${result.url ?? ""}\n${result.content ?? ""}`).join("\n\n");
  }
  await response?.body?.cancel();
  signal.throwIfAborted();
  const client = await connectMcp({ url: "https://mcp.exa.ai/mcp" }, "public", {}, 8_000, fetcher);
  try {
    const result = await client.callTool({ name: "web_search_exa", arguments: { query, numResults: 8 } }, { signal, timeout: 15_000 });
    if (result.isError === true || !Array.isArray(result.content)) throw new Error("Keyless web search failed");
    return result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n\n");
  } finally {
    await client.close();
  }
}
