// baskule: files past the usual cap are only for Node servers a client reaches directly. A space is
// always behind the installation's front, whatever address or header the request carries.
import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import { isDirectRouteRequest } from "../auth/utils.ts";
import { resolveBaskuleFrontAuth } from "../auth/BaskuleFrontAuth.ts";
import { BaskuleRpcPolicy } from "./rpcPolicy.ts";

export const acceptsDirectUploads = Effect.fn("baskule.acceptsDirectUploads")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  if ((yield* Effect.service(BaskuleRpcPolicy)) !== undefined) return false;
  return isDirectRouteRequest(request) && !(yield* resolveBaskuleFrontAuth);
});
