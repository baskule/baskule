// This module runs before the app bundle loads. Keep its imports free of app runtime code.
import type { ORCHESTRATION_PROTOCOL_VERSION_TEXT } from "@t3tools/contracts";

const ME_PATH = "/api/baskule/me";
const PUBLIC_PATH_PATTERN = /^\/(login|invite|reset-password|link|setup)\/?$/;
const SHELL_PROTOCOL: typeof ORCHESTRATION_PROTOCOL_VERSION_TEXT = "2";

export const isBaskulePublicPath = (pathname: string) => PUBLIC_PATH_PATTERN.test(pathname);

let initialMe: Promise<Response | undefined> | undefined;
const initialSpaces = new Map<
  string,
  {
    readonly descriptor: Promise<unknown>;
    readonly shell: Promise<unknown>;
  }
>();

function readStartupJson(path: string, headers: HeadersInit = {}): Promise<unknown> {
  return fetch(path, { headers, signal: AbortSignal.timeout(10_000) })
    .then((response) => (response.ok ? response.json() : undefined))
    .catch(() => undefined);
}

export function startBaskuleStartup(pathname: string) {
  if (isBaskulePublicPath(pathname)) return;
  initialMe = fetch(ME_PATH, { headers: { accept: "application/json" } })
    .then(async (response) => {
      if (!response.ok) return response;
      const me: unknown = await response
        .clone()
        .json()
        .catch(() => undefined);
      if (typeof me !== "object" || me === null || !("spaces" in me) || !Array.isArray(me.spaces)) {
        return response;
      }
      // Two spaces use four requests and leave room for app assets on HTTP/1.1.
      for (const space of me.spaces.slice(0, 2)) {
        if (typeof space?.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(space.id)) continue;
        const base = `/s/${space.id}`;
        initialSpaces.set(space.id, {
          descriptor: readStartupJson(`${base}/.well-known/t3/environment`),
          shell: readStartupJson(`${base}/api/orchestration/shell?omitIdleSubagents=1`, {
            "x-t3-orchestration-protocol": SHELL_PROTOCOL,
          }),
        });
      }
      return response;
    })
    .catch(() => undefined);
}

export function takeStartupMe(path: string) {
  if (path !== ME_PATH) return undefined;
  const pending = initialMe;
  initialMe = undefined;
  return pending;
}

export function takeStartupSpace(id: string) {
  const pending = initialSpaces.get(id);
  initialSpaces.delete(id);
  return pending;
}
