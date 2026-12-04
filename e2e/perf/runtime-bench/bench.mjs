#!/usr/bin/env node
import { cpus, availableParallelism, loadavg, release, totalmem } from "node:os";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { command, json, root } from "./control.mjs";
import { createProduct } from "./product.mjs";
import { collect, suite } from "./metrics.mjs";
import { markdown, summarize } from "./report.mjs";

const usage = "node e2e/perf/runtime-bench/bench.mjs --runtime celld|workerd --label NAME [--target http://127.0.0.1:PORT] [--runs N] [--only m1,m3] [--mode fleet|dev] [--upgrade-image IMAGE]";

function options() {
  const { values } = parseArgs({ options: {
    runtime: { type: "string", default: "celld" },
    label: { type: "string" },
    target: { type: "string" },
    runs: { type: "string", default: "5" },
    only: { type: "string" },
    mode: { type: "string", default: "fleet" },
    "upgrade-image": { type: "string" },
    help: { type: "boolean" },
  } });
  if (values.help) return null;
  const { runtime, label, mode, target } = values;
  if (!["celld", "workerd"].includes(runtime)) throw new Error("Runtime must be celld or workerd");
  if (!["fleet", "dev"].includes(mode)) throw new Error("Mode must be fleet or dev");
  if (!label || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(label)) throw new Error("Label must be 1–63 letters, digits, underscores or hyphens");
  if (!/^[1-9][0-9]*$/.test(values.runs) || !Number.isSafeInteger(Number(values.runs))) throw new Error("Runs must be a positive integer");
  const selected = values.only ? [...new Set(values.only.toLowerCase().split(","))] : Object.keys(suite);
  if (!selected.every((id) => Object.hasOwn(suite, id))) throw new Error("Metrics must be m1 through m9");
  if (mode === "dev" && values["upgrade-image"]) throw new Error("An upgrade image requires fleet mode");
  return { runtime, label, mode, target, runs: Number(values.runs), selected, upgradeImage: values["upgrade-image"] };
}

async function main(config) {
  const startedAt = new Date().toISOString();
  const evidence = resolve(root, process.env.RUNTIME_BENCH_EVIDENCE ?? ".run/evidence/runtime-bench");
  const directory = join(evidence, `${config.label}-${startedAt.replace(/:/g, "-")}`);
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });
  const result = {
    schema: 1, startedAt, runtime: config.runtime, mode: config.mode, label: config.label, requestedRuns: config.runs,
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
  try {
    console.log(`Evidence ${directory}`);
    const url = new URL(`./${config.runtime}.mjs`, import.meta.url);
    const { createAdapter } = await import(url).catch((error) => {
      if (error.code === "ERR_MODULE_NOT_FOUND" && error.url === url.href) {
        throw new Error(`The ${config.runtime} adapter is not installed. See the adapter contract in README.md`);
      }
      throw error;
    });
    const { mode, target, upgradeImage } = config;
    adapter = await createAdapter({ mode, target, upgradeImage, directory });
    result.environment.target = adapter.target;
    result.environment.storage = adapter.storage;
    result.environment.version = await json(`${adapter.target}/version.json`);
    result.environment.stack = await adapter.facts();
    const product = await createProduct(adapter);
    result.environment.workload = { model: product.settings.ai.model.id, spaceIdleMinutes: product.settings.idleMinutes };
    await save();
    for (const metric of config.selected) await collect(metric, adapter, product, config.runs, result.metrics[metric], save);
  } catch (error) {
    result.error = error.message;
    throw error;
  } finally {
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
