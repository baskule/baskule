import {
  ProviderDriverKind,
  type OrchestrationV2ProviderThread,
  type ThreadId,
} from "@t3tools/contracts";
import { BASKULE_PI_MCP_APP_PATH } from "@t3tools/contracts/baskule";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { piRecordField, piRecordString } from "./rpc.ts";

export class PiMcpAppFetch extends Context.Service<
  PiMcpAppFetch,
  (request: Request) => Promise<Response>
>()("@t3tools/provider-pi/server/mcpApps/PiMcpAppFetch") {}

const encodeAppRequest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const protocolError = (detail: string, payload: unknown) =>
  new ProviderAdapter.ProviderAdapterProtocolError({
    driver: ProviderDriverKind.make("pi"),
    detail,
    payload,
  });

export function makePiMcpApps(
  fetchApp: (request: Request) => Promise<Response>,
  snapshot: ProviderHost["Service"]["snapshotMcpApp"],
) {
  const appRequest = <A>(
    providerThread: OrchestrationV2ProviderThread,
    operation: "tools" | "call" | "resource",
    server: string,
    extra: Record<string, unknown> = {},
  ) =>
    encodeAppRequest({
      sessionID: providerThread.nativeThreadRef?.nativeId,
      operation,
      server,
      ...extra,
    }).pipe(
      Effect.mapError((cause) => protocolError("Invalid MCP app request", cause)),
      Effect.flatMap((body) =>
        Effect.tryPromise({
          try: async (signal) => {
            if (!providerThread.nativeThreadRef?.nativeId)
              throw new Error("Pi MCP app session is unavailable");
            const response = await fetchApp(
              new Request(`http://agent${BASKULE_PI_MCP_APP_PATH}`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body,
                signal,
              }),
            );
            if (!response.ok) throw new Error(`MCP app bridge: HTTP ${response.status}`);
            return (await response.json()) as A;
          },
          catch: (cause) => protocolError("MCP app request failed", cause),
        }),
      ),
    );

  const runtime: ProviderAdapter.ProviderAdapterV2McpApps = {
    listTools: (i) => appRequest(i.providerThread, "tools", i.server),
    callTool: (i) =>
      appRequest(i.providerThread, "call", i.server, { name: i.tool, args: i.arguments }),
    readResource: (i) => appRequest(i.providerThread, "resource", i.server, { uri: i.uri }),
  };

  const withSnapshot = Effect.fn("PiMcpApps.withSnapshot")(function* (
    providerThread: OrchestrationV2ProviderThread,
    threadId: ThreadId,
    resultRecord: unknown,
    result: unknown,
  ) {
    const details = piRecordField(resultRecord, "details");
    const server = piRecordString(details, "server");
    const tool = piRecordString(details, "tool");
    const resourceUri = piRecordString(details, "resourceUri");
    if (!snapshot || !server || !tool || !resourceUri?.startsWith("ui://")) return result;

    const app = yield* runtime.readResource({ providerThread, server, uri: resourceUri }).pipe(
      Effect.flatMap(({ contents }) => snapshot({ threadId, server, tool, resourceUri, contents })),
      Effect.timeout("10 seconds"),
      Effect.tapError((cause) => Effect.logWarning("MCP application snapshot failed", cause)),
      Effect.orElseSucceed(() => undefined),
    );
    return app ? { t3McpApp: app, result } : result;
  });

  return { runtime, withSnapshot };
}
