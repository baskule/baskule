// celld leaves the file URL helpers unimplemented. Resolve named imports through
// this POSIX shim so the embedded Pi SDK can load.
export * from "node:url";
import * as real from "node:url";

export function pathToFileURL(p) {
  const abs = String(p).startsWith("/") ? String(p) : `/${p}`;
  return new URL("file://" + abs.split("/").map(encodeURIComponent).join("/"));
}

export function fileURLToPath(u) {
  const url = typeof u === "string" ? new URL(u) : u;
  if (url.protocol !== "file:") throw new TypeError("The URL must be of scheme file");
  return decodeURIComponent(url.pathname);
}

export default { ...(real.default ?? real), pathToFileURL, fileURLToPath };
