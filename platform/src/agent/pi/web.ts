import type { ExtensionAPI, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Parser } from "htmlparser2";
import { Type } from "typebox";
import { isPrivateHost } from "../../shared/plugin-outbound";
import type { Computerd } from "../computerd";
import { clipToolOutput } from "./output";
import { keylessSearch, nativeSearch, type NativeSearchUsage } from "./web-search";

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const OMIT = new Set(["script", "style", "noscript", "iframe", "object", "embed", "template"]);
const BLOCK = new Set(["article", "blockquote", "div", "li", "main", "p", "pre", "section", "td", "tr"]);
type Format = "text" | "markdown" | "html";

function pageText(html: string, url: URL, markdown: boolean) {
  const output: string[] = [];
  let hidden = 0;
  let link = "";
  const parser = new Parser({
    onopentag(name, attrs) {
      if (hidden || OMIT.has(name)) { hidden++; return; }
      if (BLOCK.has(name) || name === "br" || /^h[1-6]$/.test(name)) output.push("\n");
      if (!markdown) return;
      if (/^h[1-6]$/.test(name)) output.push("#".repeat(Number(name[1])) + " ");
      if (name === "li") output.push("- ");
      if (name === "a" && attrs.href) {
        try {
          const target = new URL(attrs.href, url);
          if (["http:", "https:"].includes(target.protocol)) { link = target.href; output.push("["); }
        } catch {}
      }
    },
    ontext(text) { if (!hidden) output.push(text); },
    onclosetag(name) {
      if (hidden) { hidden--; return; }
      if (name === "a" && link) { output.push(`](${link})`); link = ""; }
      if (BLOCK.has(name) || /^h[1-6]$/.test(name)) output.push("\n");
    },
  });
  parser.end(html);
  return output.join("").replace(/\n[\t ]*\n(?:[\t ]*\n)*/g, "\n\n").trim();
}

async function readText(response: Response) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return chunks.join("") + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error("Web response exceeds 5 MiB");
      chunks.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    await reader.cancel();
  }
}

export async function fetchPage(input: string, format: Format, signal: AbortSignal, fetcher: typeof fetch = fetch) {
  let url = new URL(input);
  for (let redirects = 0; redirects <= 10; redirects++) {
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || isPrivateHost(url.hostname)) {
      throw new Error("Web fetch requires a public HTTP or HTTPS URL");
    }
    const response = await fetcher(url, {
      headers: { accept: format === "html" ? "text/html, text/*;q=0.8" : "text/markdown, text/plain, text/html;q=0.8" },
      redirect: "manual", signal,
    });
    const location = response.headers.get("location");
    if (REDIRECTS.has(response.status) && location) {
      await response.body?.cancel();
      url = new URL(location, url);
      continue;
    }
    const mime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!response.ok || !/^(text\/|application\/(?:json|[^/]+\+json|xml|[^/]+\+xml)$)/.test(mime)) {
      await response.body?.cancel();
      throw new Error(response.ok ? `Unsupported web content type: ${mime || "unknown"}` : `Web fetch failed (${response.status})`);
    }
    const body = await readText(response);
    return format !== "html" && (mime === "text/html" || mime === "application/xhtml+xml")
      ? pageText(body, url, format === "markdown")
      : body;
  }
  throw new Error("Web fetch exceeded 10 redirects");
}

export function registerWebTools(
  pi: ExtensionAPI,
  computer: Computerd,
  modelRuntime: Pick<ModelRuntime, "getAuth">,
  billing: {
    check: () => Promise<boolean>;
    record: (provider: string, model: string, usage: NativeSearchUsage) => void;
  },
) {
  const result = async (text: string, signal?: AbortSignal) => ({
    content: [{ type: "text" as const, text: await clipToolOutput(text, computer, signal) }],
    details: undefined,
  });
  pi.registerTool({
    name: "webfetch",
    label: "Fetch web page",
    description: "Read a public HTTP or HTTPS page as Markdown, plain text, or HTML.",
    exposure: "model-only",
    parameters: Type.Object({
      url: Type.String(),
      format: Type.Optional(Type.Union([Type.Literal("markdown"), Type.Literal("text"), Type.Literal("html")])),
      timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 120 })),
    }),
    async execute(_id, { url, format = "markdown", timeout = 30 }, signal) {
      const deadline = AbortSignal.timeout(Math.ceil(timeout * 1000));
      return result(await fetchPage(url, format, signal ? AbortSignal.any([signal, deadline]) : deadline), signal);
    },
  });
  pi.registerTool({
    name: "websearch",
    label: "Search the web",
    description: "Search the web for current information and sources.",
    exposure: "model-only",
    parameters: Type.Object({ query: Type.String({ minLength: 1 }) }),
    async execute(_id, { query }, signal, _update, ctx) {
      const deadline = AbortSignal.timeout(45_000);
      const searchSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      let answer: string | undefined;
      const model = ctx.model;
      if ((model?.api === "openai-responses" || model?.api === "anthropic-messages") && await billing.check()) {
        const search = await (async () => {
          const credentials = await modelRuntime.getAuth(model, { signal: searchSignal });
          if (credentials) return nativeSearch(query, model, credentials.auth, searchSignal);
        })().catch(() => { searchSignal.throwIfAborted(); });
        if (search?.usage) billing.record(model.provider, model.id, search.usage);
        answer = search?.text;
      }
      answer ||= await keylessSearch(query, searchSignal).catch(() => { throw new Error("Web search is unavailable"); });
      return result(answer || "No web search results found.", signal);
    },
  });
}
