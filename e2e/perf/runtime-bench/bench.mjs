#!/usr/bin/env node
import { cpus, availableParallelism, loadavg, release, totalmem } from "node:os";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { command, json, root } from "./control.mjs";
import { createAdapter } from "./localAdapter.mjs";
import { createProduct } from "./product.mjs";
import { collect, suite } from "./metrics.mjs";
import { markdown, summarize } from "./report.mjs";

const usage = "node e2e/perf/runtime-bench/bench.mjs --label NAME [--target http://127.0.0.1:PORT] [--runs N] [--only m1,m3] [--mode standby|dev] [--https] [--bucket-latency-ms N] [--upgrade-image IMAGE]";

function options() {
  const { values } = parseArgs({ options: {
    label: { type: "string" },
    target: { type: "string" },
    runs: { type: "string", default: "5" },
    only: { type: "string" },
    mode: { type: "string", default: "standby" },
    https: { type: "boolean" },
    "bucket-latency-ms": { type: "string", default: "0" },
    "upgrade-image": { type: "string" },
    help: { type: "boolean" },
  } });
  if (values.help) return null;
  const { label, mode, target } = values;
  if (mode !== "standby" && mode !== "dev") throw new Error("Mode must be standby or dev");
  if (values.https && (mode !== "standby" || process.env.RUNTIME_BENCH_BROWSER !== "isolated")) {
    throw new Error("--https requires standby mode and RUNTIME_BENCH_BROWSER=isolated");
  }
  const bucketLatencyMs = Number(values["bucket-latency-ms"]);
  if (!/^\d+$/.test(values["bucket-latency-ms"]) || !Number.isSafeInteger(bucketLatencyMs) ||
      (bucketLatencyMs && mode !== "standby")) {
    throw new Error("--bucket-latency-ms must be a nonnegative integer for standby mode");
  }
  if (!label || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(label)) throw new Error("Label must be 1–63 letters, digits, underscores or hyphens");
  if (!/^[1-9][0-9]*$/.test(values.runs) || !Number.isSafeInteger(Number(values.runs))) throw new Error("Runs must be a positive integer");
  const selected = values.only !== undefined ? [...new Set(values.only.toLowerCase().split(","))] : Object.keys(suite);
  if (!selected.every((id) => Object.hasOwn(suite, id))) throw new Error("Metrics must be m1 through m9");
  if (mode === "dev" && values["upgrade-image"]) throw new Error("An upgrade image requires Compose");
  return { label, mode, target, https: values.https, bucketLatencyMs, runs: Number(values.runs), selected, upgradeImage: values["upgrade-image"] };
}

async function main(config) {
  const startedAt = new Date().toISOString();
  const evidence = resolve(root, process.env.RUNTIME_BENCH_EVIDENCE ?? ".run/evidence/runtime-bench");
  const directory = join(evidence, `${config.label}-${startedAt.replace(/:/g, "-")}`);
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });
  const result = {
    schema: 1, startedAt, runtime: "workerd", mode: config.mode, label: config.label, requestedRuns: config.runs,
    metrics: Object.fromEntries(config.selected.map((metric) => [metric, { samples: [], errors: [] }])),
    environment: {
      gitSha: await command("git", ["rev-parse", "HEAD"]),
      nodeVersion: process.version,
      host: { kernel: release(), cpu: cpus()[0]?.model, logicalCpus: cpus().length, availableParallelism: availableParallelism(),
        memoryBytes: totalmem(), loadBefore: loadavg() },
    },
  };
  const save = async () => {
    result.summary = summarize(result.metrics);
    await writeFile(join(directory, "results.json"), JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
    await writeFile(join(directory, "summary.md"), markdown(result), { mode: 0o600 });
  };
  let adapter;
  let browser;
  try {
    console.log(`Evidence ${directory}`);
    const { mode, target, upgradeImage, https, bucketLatencyMs } = config;
    adapter = await createAdapter({ mode, target, upgradeImage, https, bucketLatencyMs, directory });
    result.environment.bucketLatencyMsEachWay = bucketLatencyMs;
    result.environment.target = adapter.target;
    result.environment.storage = adapter.storage;
    result.environment.version = await json(`${adapter.target}/version.json`);
    result.environment.stack = await adapter.facts();
    const product = await createProduct(adapter);
    if (["1", "isolated"].includes(process.env.RUNTIME_BENCH_BROWSER)) {
      const { launchBrowser, watchThread } = await import("./browser.mjs");
      const isolated = process.env.RUNTIME_BENCH_BROWSER === "isolated";
      if (isolated && !adapter.browserNetwork) throw new Error("An isolated browser requires an owned Compose edge");
      const network = isolated ? adapter.browserNetwork : undefined;
      result.environment.browserNetwork = network ? "edge container" : "host";
      browser = await launchBrowser(directory, network);
      const browserProduct = network ? {
        target: network.target,
        browserCookies: product.browserCookies.map((cookie) => ({ ...cookie, url: network.target })),
      } : product;
      product.watchThread = (space, threadId, reply, label) => watchThread(browser, browserProduct, space, threadId, directory, reply, label);
      product.openThread = async (space, threadId, reply, label) => {
        const page = await product.watchThread(space, threadId, reply, label);
        try {
          return label === "steady" ? { ...page.startup, repeat: await page.reloadList() } : page.startup;
        }
        finally { await page.close(); }
      };
    }
    result.environment.workload = { model: product.settings.ai.model.id, spaceIdleMinutes: product.settings.idleMinutes };
    await save();
    for (const metric of config.selected) await collect(metric, adapter, product, config.runs, result.metrics[metric], save);
  } catch (error) {
    result.error = error.message;
    throw error;
  } finally {
    await browser?.close().catch((error) => { console.error(error.message); process.exitCode = 1; });
    try { await adapter?.close(); }
    catch (error) {
      result.cleanupError = error.message;
      console.error(error.message);
      process.exitCode = 1;
    }
    result.environment.host.loadAfter = loadavg();
    result.finishedAt = new Date().toISOString();
    await save();
  }
  if (Object.values(result.metrics).some(({ errors }) => errors.length)) process.exitCode = 1;
}

try {
  const config = options();
  if (config) await main(config);
  else console.log(usage);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
