import assert from "node:assert/strict";
import { loadavg } from "node:os";
import { until } from "./control.mjs";
import { trafficDelta } from "./proxy.mjs";
import { waitForFake } from "./product.mjs";

const signalNames = ["SIGKILL", "SIGTERM"];
const sizes = [1, 4, 8];
const probeTimeoutMs = 2_000;
const recoveryTimeoutMs = 120_000;

function summarizeProbes(probes) {
  const count = (kind) => probes.filter((probe) => probe.kind === kind).length;
  return {
    requests: probes.length,
    failures: count("failed"),
    hung: count("hung"),
    maxLatencyMs: probes.length ? Math.max(...probes.map((probe) => probe.ms)) : null,
    probes,
  };
}

async function probe(product, space, expected, since) {
  const start = performance.now();
  let kind = "ok";
  let error;
  try {
    await product.shell(product.target, space, expected, probeTimeoutMs);
  } catch (reason) {
    kind = reason.name === "TimeoutError" ? "hung" : "failed";
    error = reason.message;
  }
  return { kind, error, offsetMs: start - since, ms: performance.now() - start };
}

async function withoutPeer(adapter, owner, fn) {
  const peer = (await adapter.nodes()).find(({ id }) => id !== owner.id);
  if (!peer) return fn();
  await adapter.stop(peer.id, "SIGTERM");
  try { return await fn(); }
  finally { await adapter.start(peer.id); }
}

async function warmTurn(product, url, space, title, fn) {
  return product.withSpace(url, space, async (client) => {
    const projectId = await product.project(client);
    const threadId = await product.newThread(client, projectId, title);
    await product.turn(client, threadId);
    return fn(client, threadId);
  });
}

async function coldWake({ adapter, product, nodes, record }, trial) {
  const space = await product.space(`Cold seed ${trial}`);
  const fixture = await product.seed(nodes[0].url, space, "Persisted cold fixture");
  await adapter.restart(nodes.map(({ id }) => id));
  const { url } = (await adapter.nodes())[0];
  const start = performance.now();
  await product.control(url);
  const controlMs = performance.now() - start;
  const snapshot = await product.shell(url, space, fixture);
  const shellMs = performance.now() - start;
  const warmStart = performance.now();
  await product.shell(url, space, fixture);
  const followupShellMs = performance.now() - warmStart;
  const turn = await product.withSpace(url, space, (client) => product.turn(client, fixture.threadId, { firstSession: true }));
  record({ controlMs, shellMs, followupShellMs, firstPiSessionMs: turn.sessionMs, firstTurnMs: turn.completedMs,
    seedSequence: fixture.sequence, recoveredSequence: snapshot.snapshotSequence });
}

async function durableWrite({ product, nodes, record }, trial) {
  const { url } = nodes[0];
  const space = await product.space(`Durable write ${trial}`);
  await product.withSpace(url, space, async (client) => {
    const projectId = await product.project(client);
    const threadId = product.marker();
    const before = await product.shell(url, space, { projectId });
    const start = performance.now();
    const ack = await product.write(client, projectId, threadId, `Durable write ${trial}`);
    const ackMs = performance.now() - start;
    const after = await product.shell(url, space, { projectId, threadId, sequence: before.snapshotSequence + 1 });
    record({ ackMs, acknowledgedSequence: ack?.sequence ?? null, beforeSequence: before.snapshotSequence, afterSequence: after.snapshotSequence });
  });
}

async function burst(ctx) {
  const { adapter, product, nodes, record, runs, attempt } = ctx;
  const owner = nodes[0];
  await withoutPeer(adapter, owner, async () => {
    const spaces = [];
    for (let i = 0; i < sizes.at(-1); i++) spaces.push(await product.space(`Concurrency space ${i + 1}`));
    for (let run = 0; run < runs; run++) {
      for (const k of [...sizes.slice(run % sizes.length), ...sizes.slice(0, run % sizes.length)]) {
        await attempt(run + 1, async () => {
          const clients = [];
          try {
            for (const space of spaces.slice(0, k)) {
              const client = await product.connect(owner.url, space);
              clients.push({ client });
              const threadId = await product.newThread(client, await product.project(client), `Wave ${k} / ${run + 1}`);
              clients.at(-1).threadId = threadId;
              await product.turn(client, threadId);
            }
            const wave = await Promise.all(clients.map(({ client, threadId }) => product.prepareTurn(client, threadId)));
            const start = performance.now();
            const outcomes = await Promise.allSettled(wave.map((request) => request.send()));
            const waveMs = performance.now() - start;
            const failures = outcomes.filter((outcome) => outcome.status === "rejected").map(({ reason }) => reason.message);
            const turnsMs = outcomes.flatMap((outcome) => outcome.status === "fulfilled" ? [outcome.value.completedMs] : []);
            for (const [i, outcome] of outcomes.entries()) {
              if (outcome.status === "fulfilled") assert(await product.fakeSaw(wave[i].response), "Unverified concurrency turn");
            }
            record({ trial: run + 1, k, node: owner.id, turnsMs, waveMs, turnsPerSecond: turnsMs.length * 1000 / waveMs, failures });
            assert.equal(failures.length, 0, "One or more concurrent turns failed");
          } finally {
            for (const { client } of clients) client.close();
          }
        }, `K=${k}`);
      }
    }
  });
}

async function failover({ adapter, product, nodes, record }, trial, signal) {
  const [owner, peer] = trial % 2 ? nodes : nodes.toReversed();
  const space = await product.space(`Failover ${signal} ${trial}`);
  const fixture = await withoutPeer(adapter, owner, () => product.seed(owner.url, space, "Pre-failure fixture"));
  const survivor = (await adapter.nodes()).find(({ id }) => id === peer.id);
  const client = await product.connect(owner.url, space);
  const writes = [];
  let stopping;
  let writer;
  let ownerStopped = false;
  try {
    const prefix = product.marker();
    async function append(i) {
      const row = { index: i, id: `${prefix}-${i}`, ack: false };
      writes.push(row);
      try {
        await product.write(client, fixture.projectId, row.id, `Sequence ${i}`);
        row.ack = true;
      } catch (error) {
        row.error = error.message;
      }
    }
    for (let i = 0; i < 3; i++) await append(i);
    assert(writes.every(({ ack }) => ack), "Pre-failure write was rejected");

    const inFlight = product.marker();
    const busy = await product.prepareTurn(client, fixture.threadId, { response: "word400" });
    const busyOutcome = busy.send(`${inFlight} [[fake:long 400]] [[fake:delay 60]]`).then(() => "completed", (error) => error.message);
    await waitForFake(product, inFlight);
    writer = (async () => {
      for (let i = 3; i < 15 && client.ws.readyState === WebSocket.OPEN; i++) await append(i);
    })();
    const start = performance.now();
    stopping = adapter.stop(owner.id, signal).then(() => { ownerStopped = true; });
    let stopError;
    stopping.catch((error) => { stopError = error; });
    const probes = [];
    let firstSuccessMs;
    let recoveredMs;
    let recorded = false;
    try {
      await until(`validated shell after ${signal}`, async () => {
        if (stopError) throw stopError;
        const stoppedBeforeProbe = ownerStopped;
        probes.push(await probe(product, space, fixture, start));
        if (probes.at(-1).kind !== "ok") return false;
        firstSuccessMs ??= performance.now() - start;
        if (!stoppedBeforeProbe) return false;
        recoveredMs = performance.now() - start;
        return true;
      }, recoveryTimeoutMs);
      await stopping;
      await writer;
      const verified = await product.withSpace(survivor.url, space, async (recovered) => {
        const post = `${prefix}-post`;
        await product.write(recovered, fixture.projectId, post, "Post-failure write");
        const snapshot = await product.shell(survivor.url, space, { ...fixture, threadId: post });
        const observed = snapshot.threads.filter(({ id }) => id.startsWith(`${prefix}-`) && id !== post).map(({ id }) => id);
        return {
          acknowledgedLost: writes.filter(({ ack, id }) => ack && !observed.includes(id)).map(({ index }) => index),
          unacknowledgedApplied: writes.filter(({ ack, id }) => !ack && observed.includes(id)).map(({ index }) => index),
          duplicates: observed.length - new Set(observed).size,
          unexpected: observed.filter((id) => !writes.some((entry) => entry.id === id)),
        };
      });
      const preserved = verified.acknowledgedLost.length === 0 && verified.duplicates === 0 && verified.unexpected.length === 0;
      record({ signal, owner: owner.id, firstSuccessMs, recoveryMs: recoveredMs, busyOutcome: await busyOutcome,
        writes, ...verified, ...summarizeProbes(probes), preserved });
      recorded = true;
      assert(preserved, "Failover did not preserve the acknowledged sequence");
    } catch (error) {
      if (!recorded) record({ signal, owner: owner.id, firstSuccessMs,
        recoveryMs: recoveredMs, writes, ...summarizeProbes(probes), error: error.message });
      throw error;
    } finally {
      if (client.ws.readyState === WebSocket.OPEN) client.close();
      await stopping;
    }
  } finally {
    if (client.ws.readyState === WebSocket.OPEN) client.close();
    if (ownerStopped) await adapter.start(owner.id);
  }
}

async function memory({ adapter, product, nodes, record }, trial) {
  await product.stopSpaces();
  for (const node of nodes) {
    await adapter.restart(nodes.map(({ id }) => id));
    const owner = (await adapter.nodes()).find(({ id }) => id === node.id);
    record({ node: owner.id, spaces: 0, ...await adapter.rss(owner.id) });
    await withoutPeer(adapter, owner, async () => {
      try {
        for (let count = 1; count <= sizes.at(-1); count++) {
          const space = await product.space(`RSS ${owner.id} ${trial} ${count}`);
          await product.seed(owner.url, space, "Resident space");
          if (sizes.includes(count)) record({ node: owner.id, spaces: count, ...await adapter.rss(owner.id) });
        }
      } finally {
        await product.stopSpaces();
      }
    });
  }
}

async function bucket({ adapter, product, nodes, record }, trial) {
  await product.stopSpaces();
  const url = nodes[0].url;
  const space = await product.space(`S3 traffic ${trial}`);
  const snapshot = () => until("S3 proxy has no in-flight requests", async () => {
    const counts = await adapter.traffic();
    return counts.inFlight === 0 && counts;
  }, 15_000);
  let turn;
  let turnWindowMs;
  await warmTurn(product, url, space, "Warm S3 turn", async (client, threadId) => {
    const initial = await snapshot();
    const start = performance.now();
    await product.turn(client, threadId);
    const after = await snapshot();
    turnWindowMs = performance.now() - start;
    turn = trafficDelta(initial, after);
  });
  const initial = await snapshot();
  const started = performance.now();
  await until("one idle minute of S3 traffic", () => performance.now() - started >= 60_000, 65_000, 1000);
  const after = await snapshot();
  const idleWindowMs = performance.now() - started;
  record({ turn, turnWindowMs, idle: trafficDelta(initial, after), idleWindowMs });
}

async function upgrade({ adapter, product, nodes, record }, trial) {
  const next = trial % 2 ? adapter.upgrade.candidate : adapter.upgrade.original;
  const space = await product.space(`Upgrade ${trial}`);
  const fixture = await product.seed(nodes[0].url, space, "Rolling fixture");
  const started = performance.now();
  const probes = [];
  let rollMs;
  let rollError;
  let complete = false;
  const rolling = (async () => {
    for (const node of nodes) await adapter.upgrade.roll(node.id, next);
    rollMs = performance.now() - started;
  })().catch((error) => { rollError = error; });
  try {
    await until("rolling replacement and authenticated shell recovery", async () => {
      if (rollError) throw rollError;
      const rolledBeforeProbe = rollMs !== undefined;
      probes.push(await probe(product, space, fixture, started));
      return rolledBeforeProbe && probes.at(-1).kind === "ok";
    }, 240_000);
    complete = true;
  } finally {
    await rolling;
    record({ image: next, rollMs, complete, ...summarizeProbes(probes) });
  }
}

export const suite = {
  m1: { run: coldWake },
  m2: { run: async ({ product, nodes, record }, trial) => {
    const space = await product.space(`Warm turn ${trial}`);
    await warmTurn(product, nodes[0].url, space, "Warm Pi turn", async (client, threadId) => record(await product.turn(client, threadId)));
  } },
  m3: { run: durableWrite },
  m4: { runAll: burst },
  m5: { variants: signalNames, requires: (adapter, nodes) => nodes.length === 2 && adapter.stop && adapter.start, run: failover },
  m6: { run: memory },
  m7: { requires: (adapter) => adapter.traffic, run: bucket },
  m9: { run: async ({ adapter, nodes, record }) => {
    for (const startup of await adapter.restart(nodes.map(({ id }) => id))) record(startup);
  } },
  m8: { requires: (adapter, nodes) => nodes.length === 2 && adapter.upgrade, run: upgrade },
};

export async function collect(metric, adapter, product, runs, target, save) {
  const definition = suite[metric];
  const nodes = await adapter.nodes();
  if (definition.requires && !definition.requires(adapter, nodes)) {
    target.skipped = { m5: "Failover requires two controllable nodes", m7: "No S3 counting proxy", m8: "Requires two nodes and a distinct upgrade image" }[metric];
    await save();
    return;
  }
  const attempt = async (trial, run, variant) => {
    const progress = trial === 0 ? "setup" : `${trial}/${runs}`;
    process.stdout.write(`${metric} ${progress}${variant ? ` ${variant}` : ""}\n`);
    try { await run(); }
    catch (error) {
      target.errors.push({ trial, variant, name: error.name, message: error.message });
      process.stderr.write(`${metric} ${trial} failed: ${error.message}\n`);
    } finally { await save(); }
  };
  const ctx = { adapter, product, nodes, runs, attempt, record: (row) => target.samples.push({ load: loadavg(), ...row }) };
  if (definition.runAll) {
    await attempt(0, () => definition.runAll(ctx));
    return;
  }
  for (let trial = 1; trial <= runs; trial++) {
    for (const variant of definition.variants ?? [undefined]) {
      await attempt(trial, async () => {
        const currentNodes = await adapter.nodes();
        const record = (row) => ctx.record({ trial, ...row });
        await definition.run({ ...ctx, nodes: currentNodes, record }, trial, variant);
      }, variant);
    }
  }
}
