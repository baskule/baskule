#!/usr/bin/env node
// Builds the workerd backend and static web files. Native development also builds the web worker.
//   BASKULE_WEB_DIR        directory of the web build to serve (default: web-placeholder/)
//   BASKULE_ENTRY          Worker entry (default: src/worker.ts; the integration test uses its own)
//   BASKULE_OUT            output dir (default: dist)
//   BASKULE_MINIFY=1       minify the native workers (production: deploy/build.sh)
//   BASKULE_INSTALLATION=1  serve static files through Caddy instead of workerd
//   BASKULE_METAFILE       optional esbuild dependency report path (outside the deployed runtime directory)
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinModules } from "node:module";
import { createHash } from "node:crypto";
import { nativeEffectContinuations } from "../../app/apps/server/src/baskule/workerd/nativeEffectContinuations.mjs";
import { embeddedPi } from "../src/agent/pi/build.mjs";
import backendPaths from "../src/shared/backend-paths.json" with { type: "json" };
import { writeWorkerdConfig } from "./workerd-config.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(root, process.env.BASKULE_OUT ?? "dist");
const entry = resolve(root, process.env.BASKULE_ENTRY ?? "src/worker.ts");
const webDir = resolve(root, process.env.BASKULE_WEB_DIR ?? "web-placeholder");
const t3Bundle = join(root, "src/space/t3/space-cell.js");
const t3Build = existsSync(t3Bundle)
  ? createHash("sha256").update(readFileSync(t3Bundle)).digest("hex")
  : undefined;
// Explicit Effect operation names remain; stack positions refer to the deployed bundle.
const minify = process.env.BASKULE_MINIFY === "1";
const nativeWeb = !process.env.BASKULE_COMPONENT && process.env.BASKULE_INSTALLATION !== "1";

mkdirSync(out, { recursive: true });
const runtime = join(out, "runtime");
const webWorker = join(out, "web-worker");
rmSync(runtime, { recursive: true, force: true });
rmSync(webWorker, { recursive: true, force: true });
const t0 = Date.now();
const aliased = ["async_hooks", "crypto", "buffer", "events", "util", "stream", "path", "fs", "os"];
const bareBuiltins = builtinModules.filter((m) => !m.startsWith("_") && !aliased.includes(m));
const result = await build({
  entryPoints: { index: entry },
  outdir: runtime,
  metafile: Boolean(process.env.BASKULE_METAFILE),
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2023",
  conditions: ["workerd", "worker", "browser", "import"],
  mainFields: ["module", "main"],
  external: ["cloudflare:*", "workerd:*", "node:*", ...bareBuiltins],
  plugins: [embeddedPi, nativeEffectContinuations],
  define: {
    __BASKULE_T3_BUILD__: JSON.stringify(t3Build) ?? "undefined",
    "import.meta.url": '"file:///baskule/runtime/index.js"',
  },
  loader: { ".sql": "text", ".wasm": "copy" },
  // CommonJS dependencies use both bare and node:-prefixed builtin names.
  alias: Object.fromEntries(aliased.map((m) => [m, `node:${m}`])),
  logLevel: "warning",
  legalComments: "none",
  minify,
  keepNames: false,
  // esbuild emits an ESM bundle with CommonJS dependencies that still call require.
  banner: { js: `var require = (id) => {
  const name = String(id);
  const builtin = process.getBuiltinModule(name);
  if (builtin === undefined) {
    const error = new Error(\`Cannot find module '\${name}'\`);
    error.code = "MODULE_NOT_FOUND";
    throw error;
  }
  return builtin;
};` },
});
if (process.env.BASKULE_METAFILE) writeFileSync(process.env.BASKULE_METAFILE, JSON.stringify(result.metafile));

if (nativeWeb) await build({
  entryPoints: { index: join(root, "src/web.ts") },
  outdir: webWorker,
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2023",
  logLevel: "warning",
  legalComments: "none",
  minify,
  keepNames: false,
});

// Static web bundle.
rmSync(join(out, "web"), { recursive: true, force: true });
if (!existsSync(webDir)) throw new Error(`BASKULE_WEB_DIR not found: ${webDir}`);
cpSync(webDir, join(out, "web"), { recursive: true });

writeWorkerdConfig(out, { component: process.env.BASKULE_COMPONENT, nativeWeb });
const caddyfile = join(out, "Caddyfile");
if (process.env.BASKULE_INSTALLATION === "1") {
  const template = readFileSync(join(root, "../deploy/workerd/Caddyfile"), "utf8");
  writeFileSync(caddyfile, template.replace("@BACKEND_PATHS@", backendPaths.join(" ")));
} else {
  rmSync(caddyfile, { force: true });
}

const version = process.env.BASKULE_VERSION ?? readFileSync(join(root, "../VERSION"), "utf8").trim();
writeFileSync(join(out, "web", "version.json"), JSON.stringify({ version }));
console.error(`built ${runtime}/index.js${minify ? " (minified)" : ""} + web (${webDir}) in ${Date.now() - t0} ms`);
