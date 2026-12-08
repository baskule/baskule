import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createApi } from "../../journeys/api.mjs";
import { RpcClient } from "../../../platform/src/space/test/rpc-client.mjs";
import { json, until } from "./control.mjs";

const model = { providerId: "custom", id: "fake-model" };
const terminal = new Set(["completed", "failed", "cancelled", "interrupted"]);

export async function createProduct(adapter) {
  const { target, fakeUrl, fakeRequestsUrl } = adapter;
  const api = createApi({ urls: { loopback: target, front: target }, admin: adapter.admin });
  const admin = await api.adminSession();
  const settingsPath = "/api/baskule/admin/settings";
  if (adapter.configureFake) {
    const { apiKeyConfigured: _chatKey, transcriptionApiKeyConfigured: _transcriptionKey, authentication: _auth, ...current } = await admin.json("GET", settingsPath);
    await admin.json("PATCH", settingsPath, {
      ...current, apiKey: "fake-llm-key",
      ai: { providerId: model.providerId, baseUrl: fakeUrl, model: {
        id: model.id, name: model.id, image: true, pdf: true, limit: { context: 200_000, output: 16_000 }, settings: {},
      } },
    });
  }
  const settings = await admin.json("GET", settingsPath);
  assert(settings.ai?.providerId === model.providerId && settings.ai.baseUrl === fakeUrl && settings.ai.model?.id === model.id,
    "Refusing to send chat unless the product settings point to this target's fake LLM");
  const owner = await api.person("RuntimeBench", randomUUID());
  const browserCookies = owner.cookie.split("; ").map((part) => {
    const equals = part.indexOf("=");
    return { name: part.slice(0, equals), value: part.slice(equals + 1), url: target };
  });
  const spaces = new Set();
  async function space(name) {
    const id = await api.teamSpace(admin, name, [owner]);
    spaces.add(id);
    return id;
  }
  async function stopSpaces() {
    for (const id of spaces) {
      await admin.json("POST", `/api/baskule/admin/spaces/${id}/stop`, {});
      spaces.delete(id);
    }
  }
  const marker = () => `bench-${randomUUID()}`;

  function control(url) {
    return json(`${url}/api/baskule/me`, { headers: owner.headers({ origin: url }) }).then((me) => {
      assert.equal(me.user.id, owner.me.user.id);
    });
  }

  async function shell(url, spaceId, expected, timeout = 30_000) {
    const snapshot = await json(`${url}/s/${spaceId}/api/orchestration/shell`, {
      signal: AbortSignal.timeout(timeout),
      headers: owner.headers({ origin: url, "x-t3-orchestration-protocol": "2" }),
    });
    assert(Array.isArray(snapshot.projects) && Array.isArray(snapshot.threads) && Number.isSafeInteger(snapshot.snapshotSequence),
      "Shell response omitted projects, threads, or snapshotSequence");
    assert(snapshot.snapshotSequence >= (expected?.sequence ?? 0), "Shell snapshot sequence moved backwards");
    if (expected?.projectId) assert(snapshot.projects.some((project) => project.id === expected.projectId), "Seeded project was missing");
    if (expected?.threadId) assert(snapshot.threads.some((thread) => thread.id === expected.threadId), "Seeded thread was missing");
    return snapshot;
  }

  async function connect(url, spaceId) {
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/s/${spaceId}/ws?orchestrationProtocol=2`, {
      headers: owner.headers({ origin: url }),
    });
    const client = new RpcClient(ws);
    return new Promise((resolve, reject) => {
      const timeout = AbortSignal.timeout(15_000);
      const fail = () => {
        ws.close();
        reject(new Error(`Space WebSocket failed (${timeout.aborted ? "timed out" : "upgrade"})`));
      };
      timeout.addEventListener("abort", fail, { once: true });
      ws.addEventListener("error", fail, { once: true });
      ws.addEventListener("open", () => {
        timeout.removeEventListener("abort", fail);
        ws.removeEventListener("error", fail);
        resolve(client);
      }, { once: true });
    });
  }

  async function withSpace(url, spaceId, fn) {
    const client = await connect(url, spaceId);
    try { return await fn(client); }
    finally { client.close(); }
  }

  const project = async (client) => (await client.ok("projects.ensureScratch", {})).projectId;
  const newThread = (client, projectId, title) =>
    api.launch(client, projectId, "", title, { generateTitle: false, initialMessage: undefined });

  const fakeSaw = async (text) => {
    const requests = await json(fakeRequestsUrl);
    const matches = requests.filter((request) => request.messages?.some((message) =>
      message.role === "user" && JSON.stringify(message.content).includes(text)));
    assert(matches.every((request) => request.model === model.id), "Unexpected model reached the fake LLM");
    return matches.length > 0;
  };

  async function prepareTurn(client, threadId, { firstSession = false, response = marker() } = {}) {
    const messageId = `message:bench:${randomUUID()}`;
    const ready = Promise.withResolvers();
    const completion = Promise.withResolvers();
    completion.promise.catch(() => {});
    let at;
    let sessionMs;
    let completedMs;
    let answer;
    const fail = (message) => (at === undefined ? ready : completion).reject(new Error(message));
    const unsubscribe = client.stream("orchestration.subscribeThread", { threadId }, (value) => {
      if (value.snapshot || value.projection || value.kind === "synchronized") ready.resolve();
      const event = value.event;
      if (!event || at === undefined) return;
      const payload = event.payload;
      if (event.type === "provider-thread.updated" && payload.driver === "pi" && payload.nativeThreadRef?.nativeId?.endsWith(".jsonl")) {
        sessionMs ??= performance.now() - at;
      }
      if (event.type.startsWith("message.") && payload.role === "assistant" && payload.text?.includes(response)) {
        answer = true;
      }
      if (event.type === "run.updated" && payload.userMessageId === messageId && terminal.has(payload.status)) {
        if (payload.status !== "completed") {
          fail(`Run ended with ${payload.status}`);
          return;
        }
        completedMs ??= performance.now() - at;
      }
      if (completedMs !== undefined && answer && (!firstSession || sessionMs !== undefined)) {
        completion.resolve({ completedMs: performance.now() - at, terminalMs: completedMs,
          ...(firstSession ? { sessionMs } : {}) });
      }
    }, () => fail("Thread stream ended before the run completed"));
    client.closed.then(() => fail("Socket closed before the run completed"));
    function cleanup() {
      if (client.ws.readyState === WebSocket.OPEN) unsubscribe();
    }

    const deadline = AbortSignal.timeout(15_000);
    const onDeadline = () => fail("Thread subscription did not deliver an initial snapshot");
    deadline.addEventListener("abort", onDeadline, { once: true });
    try { await ready.promise; }
    catch (error) { cleanup(); throw error; }
    finally { deadline.removeEventListener("abort", onDeadline); }

    return {
      response,
      send(text = `Runtime benchmark [[fake:text ${response}]]`) {
        const deadline = AbortSignal.timeout(90_000);
        const onDeadline = () => fail("Timed out waiting for completed run and verified assistant message");
        deadline.addEventListener("abort", onDeadline, { once: true });
        const startedAt = Date.now();
        at = performance.now();
        const ack = api.send(client, threadId, text, undefined, { messageId }).then(() => performance.now() - at);
        return Promise.all([ack, completion.promise]).then(([ackMs, result]) => ({ startedAt, ackMs, ...result })).finally(() => {
          deadline.removeEventListener("abort", onDeadline);
          cleanup();
        });
      },
    };
  }

  async function turn(client, threadId, options) {
    const request = await prepareTurn(client, threadId, options);
    const result = await request.send();
    assert(await fakeSaw(request.response), "The fake LLM did not receive the measured prompt");
    return { ...result, response: request.response };
  }

  async function seed(url, spaceId, name) {
    const fixture = await withSpace(url, spaceId, async (client) => {
      const projectId = await project(client);
      return { projectId, threadId: await newThread(client, projectId, name) };
    });
    const snapshot = await shell(url, spaceId, fixture);
    return { ...fixture, sequence: snapshot.snapshotSequence };
  }

  function write(client, projectId, threadId, title) {
    return api.dispatch(client, {
      type: "thread.create", projectId, threadId, title,
      creationSource: "web", createdBy: "user", modelSelection: api.MODEL,
      runtimeMode: "full-access", interactionMode: "default", branch: null, worktreePath: null,
    });
  }

  return { target, browserCookies, space, stopSpaces, control, shell, connect, withSpace, turn, prepareTurn, project, newThread, seed, write, fakeSaw, marker, settings };
}

export async function waitForFake(product, marker) {
  return until("the fake LLM to receive the in-flight workload", () => product.fakeSaw(marker), 30_000, 30);
}
