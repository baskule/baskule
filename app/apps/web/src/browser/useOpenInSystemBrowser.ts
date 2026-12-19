import type { EnvironmentId } from "@t3tools/contracts";
import { isWildcardHost } from "@t3tools/shared/hostClassification";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { translatableError } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react";

import { readLocalApi } from "~/localApi";

import { resolveReachableExternalServerUrl } from "./browserTargetResolver";

/** The port of an http(s) URL on a loopback or wildcard host; null for any other URL. */
export function loopbackWebPort(url: string): number | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!isLoopbackHost(parsed.hostname) && !isWildcardHost(parsed.hostname)) return null;
    return Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  } catch {
    return null;
  }
}

export async function openInSystemBrowser(
  environmentId: EnvironmentId | null,
  url: string,
): Promise<void> {
  const api = readLocalApi();
  if (!api) throw translatableError(msg("Link opening is unavailable."));
  await api.shell.openExternal(
    environmentId === null || loopbackWebPort(url) === null
      ? url
      : resolveReachableExternalServerUrl(environmentId, url),
  );
}
