export const PI_PARITY_PLUGIN = "pi-parity-vendor";

export async function fakePluginVendor(request: Request, account: string) {
  if (request.headers.get("authorization") !== `Bearer fixture-${account}`) return new Response(null, { status: 401 });
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const input = await request.json<{ id?: number; method: string; params?: { protocolVersion?: string } }>();
  if (input.id === undefined) return new Response(null, { status: 202 });
  const result = input.method === "initialize" ? {
    protocolVersion: input.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test vendor", version: "local" },
  } : input.method === "tools/list" ? {
    tools: [{ name: "lookup", description: "Use the author's vendor account", inputSchema: { type: "object", properties: {} } }],
  } : { content: [{ type: "text", text: `pi-plugin-${account}` }] };
  return Response.json({ jsonrpc: "2.0", id: input.id, result });
}
