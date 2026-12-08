import { execFile, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { once } from "node:events";
import { waitFor } from "../../../platform/src/space/test/rpc-client.mjs";

export const root = realpathSync(resolve(import.meta.dirname, "../../.."));
const exec = promisify(execFile);

export async function command(file, args, options = {}) {
  const { stdout } = await exec(file, args, { cwd: root, timeout: 180_000, maxBuffer: 8 << 20, ...options });
  return stdout.trim();
}

export async function json(url, options = {}) {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: "error", ...options });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`${options.method ?? "GET"} ${new URL(url).pathname}: HTTP ${response.status}`);
  }
  return response.json();
}

export const until = (label, predicate, timeout = 120_000, interval = 100) =>
  waitFor(label, predicate, timeout, interval);

export async function acquireStackLock() {
  const lock = spawn("bash", ["-c", `
    set -e
    source deploy/lib.sh
    export STACK_LOCK_OWNER=runtime-bench-$$ STACK_LOCK_WAIT=600 STACK_LOCK_IGNORE=0
    stack_lock_acquire "$$" runtime-bench
    trap stack_lock_release EXIT
    printf '%s\\n' locked
    read -r release || true
  `], { cwd: root, stdio: ["pipe", "pipe", "inherit"] });
  const reader = createInterface({ input: lock.stdout });
  const closed = once(lock, "close");
  try {
    const [line] = await Promise.race([once(reader, "line"), closed.then(() => [])]);
    if (line !== "locked") throw new Error("Could not acquire the worktree deployment lock");
  } catch (error) {
    lock.stdin.end();
    throw error;
  }
  return async () => {
    lock.stdin.end("\n");
    await closed;
  };
}
