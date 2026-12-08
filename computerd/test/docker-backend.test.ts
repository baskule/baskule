import { test } from "node:test";
import assert from "node:assert/strict";
import { DockerBackend } from "../src/docker.ts";

function stub(fields: Record<string, unknown>) {
  const backend: InstanceType<typeof DockerBackend> = Object.create(DockerBackend.prototype);
  Object.assign(backend, fields);
  return backend as any;
}

const machine = (name: string, labels: Record<string, string>) => ({ name, phase: "ready", image: "i", labels, error: null });

test("an unscoped computerd stops only unscoped computers when its guard fails", async () => {
  const stopped: string[] = [];
  const backend = stub({
    guardInstance: "", guardVerified: undefined,
    list: async () => [machine("mine", { "baskule.managed": "true" }), machine("other", { "baskule.managed": "true", "baskule.instance": "other" })],
    stop: async (name: string) => { stopped.push(name); },
  });
  await backend.stopUnguarded();
  assert.deepEqual(stopped, ["mine"]);
});

test("a scoped computerd stops its own computers and nothing once the guard is verified again", async () => {
  const stopped: string[] = [];
  let listed: Record<string, string> = {};
  const backend = stub({
    guardInstance: "a", guardVerified: undefined,
    list: async (labels: Record<string, string>) => { listed = labels; return [machine("x", { "baskule.instance": "a" })]; },
    stop: async (name: string) => { stopped.push(name); },
  });
  await backend.stopUnguarded();
  assert.deepEqual(listed, { "baskule.managed": "true", "baskule.instance": "a" });
  assert.deepEqual(stopped, ["x"]);
  backend.guardVerified = true;
  stopped.length = 0;
  await backend.stopUnguarded();
  assert.deepEqual(stopped, []);
});

test("deleting a space removes its container and disk", async () => {
  const requests: string[] = [];
  const backend = stub({
    request: async (method: string, path: string) => { requests.push(`${method} ${path}`); },
  });
  const result = await backend.remove("os-scoped", "baskule-space-scoped");
  assert.deepEqual(result, { machineDeleted: true, diskDeleted: true });
  assert.deepEqual(requests, ["DELETE /containers/os-scoped?force=true", "DELETE /volumes/baskule-space-scoped"]);
});
