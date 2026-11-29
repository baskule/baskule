const MCP_HOST = "baskule-mcp.internal";

type Handler = (request: Request) => Promise<Response>;
const handlers = new Map<string, Handler>();

export const fetchLazyMcp: typeof fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname !== MCP_HOST) return fetch(input, init);
  const handler = handlers.get(decodeURIComponent(url.pathname.split("/")[1] ?? ""));
  return handler ? handler(new Request(input, init)) : Promise.resolve(new Response("unknown MCP endpoint", { status: 404 }));
};

export function registerLazyMcp(key: string, handler: Handler) {
  handlers.set(key, handler);
  return {
    url: `http://${MCP_HOST}/${encodeURIComponent(key)}/mcp`,
    unregister: () => { if (handlers.get(key) === handler) handlers.delete(key); },
  };
}
