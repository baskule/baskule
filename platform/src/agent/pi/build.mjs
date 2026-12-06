import { build as bundle } from "esbuild";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const extensionFile = fileURLToPath(new URL("../../../../app/packages/provider-pi/src/server/mcpExtensionSource.ts", import.meta.url));
const sessionFilesModule = fileURLToPath(new URL("./session-files.ts", import.meta.url));
const piDist = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
const resolvePiDependency = createRequire(join(piDist, "index.js")).resolve;

function replaceOnce(source, from, to) {
  const chunks = source.split(from);
  if (chunks.length !== 2) throw new Error(`Pi 1.7.0 source changed at ${from}`);
  return chunks.join(to);
}

export const embeddedPi = {
  name: "baskule-embedded-pi",
  setup(build) {
    build.onResolve({ filter: /^pi-cell:quickjs\.wasm$/ }, () => ({ path: resolvePiDependency("quickjs-wasi/quickjs.wasm") }));
    build.onResolve({ filter: /^pi-cell:session-files$/ }, () => ({ path: sessionFilesModule }));
    build.onResolve({ filter: /^pi-cell:t3-extension$/ }, () => ({ path: extensionFile, namespace: "pi-extension" }));
    build.onLoad({ filter: /.*/, namespace: "pi-extension" }, async ({ path }) => {
      const result = await bundle({ entryPoints: [path], bundle: true, platform: "node", format: "esm", write: false });
      const { PI_T3_MCP_EXTENSION_SOURCE } = await import(
        "data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text).toString("base64")
      );
      const source = PI_T3_MCP_EXTENSION_SOURCE.replace(
        "export default async function t3McpExtension(pi: ExtensionAPI) {",
        "return async function t3McpExtension(pi: ExtensionAPI) {",
      );
      const firstBodyLine = source.indexOf("const URL_ENV");
      let body = source.slice(firstBodyLine);
      body = replaceOnce(body, 'await NodeFSP.readFile(path, "utf8")', 'await readSkill(path)');
      body = replaceOnce(body, "const launchCwd = process.cwd();", "const launchCwd = workspace.cwd;");
      body = replaceOnce(body, "NodeFSP.realpath(launchCwd)", "workspace.realpath(launchCwd)");
      body = replaceOnce(body, "NodeFSP.realpath(cwd)", "workspace.realpath(cwd)");
      body = replaceOnce(body, "NodeFSP.realpath(candidate)", "workspace.realpath(candidate)");
      body = replaceOnce(body, "const file = await NodeFSP.stat(real);", "const file = await workspace.stat(real);");
      body = replaceOnce(body, "(await NodeFSP.stat(real)).isDirectory()", "(await workspace.stat(real)).isDirectory()");
      body = replaceOnce(body, "NodeFSP.lstat(candidate)", "workspace.lstat(candidate)");
      // Only SDK tools installed by coding.ts inherit the built-in policy. Tools
      // from the plugin proxy and the bundled extension have their own source.
      body = replaceOnce(body, 'tool.sourceInfo?.source === "builtin" &&\n      (tool.sourceInfo.path === "builtin:" + name || tool.sourceInfo.path === "<builtin:" + name + ">")',
        'tool.sourceInfo?.source === "sdk" && tool.sourceInfo.path === "<sdk:" + name + ">"');
      return {
        resolveDir: piDist,
        loader: "ts",
        contents: source.slice(0, firstBodyLine).replace('from "typebox"', `from ${JSON.stringify(resolvePiDependency("typebox"))}`) +
          "\nexport function createT3Extension(process, fetch, readSkill, workspace) {\n" + body + "\n}",
      };
    });
    build.onLoad({ filter: /pi-coding-agent[/\\]dist[/\\]core[/\\]agent-session\.js$/ }, async ({ path }) => ({
      contents: replaceOnce(await readFile(path, "utf8"), 'readFileSync(skill.filePath, "utf-8")',
        'skill.managedContent ?? readFileSync(skill.filePath, "utf-8")'),
      loader: "js",
    }));
    build.onLoad({ filter: /pi-coding-agent[/\\]dist[/\\]core[/\\]session-manager\.js$/ }, async ({ path }) => {
      let source = await readFile(path, "utf8");
      const names = ["appendFileSync", "closeSync", "existsSync", "mkdirSync", "openSync", "readdirSync", "readSync", "statSync", "writeFileSync"];
      source = replaceOnce(source, 'import { appendFileSync, closeSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readSync, statSync, writeFileSync, } from "fs";',
        'import { createReadStream } from "fs";\nimport { sessionFiles } from "pi-cell:session-files";\n' +
        names.map(name => `const ${name} = (...args) => sessionFiles().${name}(...args);`).join("\n"));
      source = replaceOnce(source, 'import { StringDecoder } from "string_decoder";', "");
      source = source.replaceAll('new StringDecoder("utf8")', 'new TextDecoder()')
        .replaceAll('decoder.write(buffer.subarray(0, bytesRead))', 'decoder.decode(buffer.subarray(0, bytesRead), { stream: true })')
        .replaceAll('decoder.end()', 'decoder.decode()');
      return { contents: source, loader: "js" };
    });
    build.onResolve({ filter: /^pi-cell:(auth|inline-extension)$/ }, ({ path }) => ({
      path: join(piDist, path === "pi-cell:auth" ? "core/auth-storage.js" : "core/extensions/loader.js"),
    }));
    build.onResolve({ filter: /^@earendil-works\/pi-coding-agent$/ }, args =>
      (args.importer.endsWith("/agent/pi/coding.ts") || args.namespace === "pi-extension") ? { path: "sdk", namespace: "pi-cell" } : undefined);
    build.onLoad({ filter: /^sdk$/, namespace: "pi-cell" }, () => ({
      resolveDir: piDist,
      contents: `
        export { createAgentSession, createAgentSessionRuntime } from "./core/sdk.js";
        export { createBashToolDefinition } from "./core/tools/bash.js";
        export { createReadToolDefinition } from "./core/tools/read.js";
        export { createWriteToolDefinition } from "./core/tools/write.js";
        export { createEditToolDefinition } from "./core/tools/edit.js";
        export { createLsToolDefinition } from "./core/tools/ls.js";
        export { createFindToolDefinition } from "./core/tools/find.js";
        export { createGrepToolDefinition } from "./core/tools/grep.js";
        export { stripFrontmatter } from "./utils/frontmatter.js";
        export { createExtensionRuntime } from "./core/extensions/loader.js";
        export { createEventBus } from "./core/event-bus.js";
        export { defineTool } from "./core/extensions/index.js";
        export { ModelRuntime } from "./core/model-runtime.js";
        export { SessionManager } from "./core/session-manager.js";
        export { SettingsManager } from "./core/settings-manager.js";
        export { runRpcMode } from "./modes/rpc/rpc-mode.js";
      `,
    }));
    build.onLoad({ filter: /pi-coding-agent[/\\]dist[/\\]config\.js$/ }, async ({ path }) => {
      const manifest = JSON.parse(await readFile(join(piDist, "../package.json"), "utf8"));
      let source = await readFile(path, "utf8");
      // The single-module deployment has neither import.meta.url nor a package directory.
      source = source.replaceAll("import.meta.url", '"file:///tmp/pi-cell/dist/config.js"');
      source = replaceOnce(source, source.slice(source.indexOf("let pkg = {};"), source.indexOf("const piConfigName = ")),
        `const pkg = ${JSON.stringify({ name: manifest.name, version: manifest.version, piConfig: manifest.piConfig })};\nlet startupPackageJsonPath;\n`);
      return { contents: source, loader: "js" };
    });
    build.onResolve({ filter: /^(node:)?module$/ }, args =>
      /[/\\]@earendil-works[/\\]pi-(coding-agent|tui)[/\\]/.test(args.importer)
        ? { path: "module", namespace: "pi-cell" } : undefined);
    build.onLoad({ filter: /^module$/, namespace: "pi-cell" }, () => ({
      contents: `
        export * from "node:module";
        export function createRequire() {
          const load = name => {
            const value = process.getBuiltinModule(name);
            if (value === undefined) throw new Error("Pi cell cannot require " + name);
            return value;
          };
          load.resolve = name => { throw new Error("Pi cell cannot resolve " + name); };
          return load;
        }
      `,
    }));
    build.onResolve({ filter: /^proper-lockfile$/ }, args =>
      args.importer.includes("/pi-coding-agent/") ? { path: "lockfile", namespace: "pi-cell" } : undefined);
    build.onLoad({ filter: /^lockfile$/, namespace: "pi-cell" }, () => ({
      contents: `
        const unsupported = () => { throw new Error("Pi cell uses in-memory credentials and settings"); };
        export default { lock: unsupported, lockSync: unsupported, unlock: unsupported, unlockSync: unsupported };
      `,
    }));
    build.onLoad({ filter: /pi-coding-agent[/\\]dist[/\\]core[/\\]agent-session-runtime\.js$/ }, async ({ path }) => {
      const source = await readFile(path, "utf8");
      return {
        contents: 'import { sessionFiles } from "pi-cell:session-files";\n' +
          replaceOnce(source, "!existsSync(currentSessionFile)", "!sessionFiles().existsSync(currentSessionFile)"),
        loader: "js",
      };
    });
    build.onLoad({ filter: /pi-coding-agent[/\\]dist[/\\]core[/\\]session-cwd\.js$/ }, async ({ path }) => {
      const source = await readFile(path, "utf8");
      return {
        contents: replaceOnce(source, "!sessionCwd || existsSync(sessionCwd)",
          '!sessionCwd || sessionCwd === "/sandbox/space" || sessionCwd.startsWith("/sandbox/space/") || existsSync(sessionCwd)'),
        loader: "js",
      };
    });
    build.onLoad({ filter: /pi-coding-agent[/\\]dist[/\\]core[/\\]model-runtime\.js$/ }, async ({ path }) => {
      let source = await readFile(path, "utf8");
      source = replaceOnce(source, source.slice(source.indexOf("        const builtinModelDataGeneratedAt = "), source.indexOf("        const runtime = new ModelRuntime")),
        "        const providers = [];\n");
      source = replaceOnce(source, "providers, process.env.PI_OFFLINE === undefined", "providers, false");
      return { contents: source, loader: "js" };
    });
    build.onLoad({ filter: /pi-coding-agent[/\\]dist[/\\]core[/\\]http-dispatcher\.js$/ }, async ({ path }) => {
      let source = await readFile(path, "utf8");
      source = replaceOnce(source, 'import * as undici from "undici";', "");
      source = replaceOnce(source, 'import { EventEmitter } from "node:events";', "");
      source = replaceOnce(source, source.slice(source.indexOf("export function applyHttpProxySettings")),
        'export const applyHttpProxySettings = () => {};\nexport const configureHttpDispatcher = () => {};\n');
      return { contents: source, loader: "js" };
    });
    build.onLoad({ filter: /pi-coding-agent[/\\]dist[/\\]core[/\\]extensions[/\\]loader\.js$/ }, async ({ path }) => {
      let source = await readFile(path, "utf8");
      source = source.replaceAll("import.meta.url", '"file:///tmp/pi-cell/dist/core/extensions/loader.js"');
      source = replaceOnce(source, source.slice(source.indexOf("const isNodeSeaBinary = "), source.indexOf("/**\n * Get aliases for jiti")),
        `const usesEmbeddedModules = false;
const isTypeScriptSourceRuntime = false;
const unavailable = async () => { throw new Error("Pi cell only supports bundled extensions"); };
const getCreateJiti = unavailable;
const getVirtualModules = unavailable;
`);
      return { contents: source, loader: "js" };
    });
    build.onLoad({ filter: /pi-coding-agent[/\\]dist[/\\]modes[/\\]rpc[/\\]rpc-mode\.js$/ }, async ({ path }) => {
      let source = await readFile(path, "utf8");
      source = replaceOnce(source, 'import { flushRawStdout, takeOverStdout, waitForRawStdoutBackpressure, writeRawStdout, } from "../../core/output-guard.js";',
        "const waitForRawStdoutBackpressure = async () => {};");
      source = replaceOnce(source, 'import { killTrackedDetachedChildren } from "../../utils/shell.js";', "");
      source = replaceOnce(source, 'import { writeDiagnosticsToStderr } from "../diagnostics-stderr.js";', "");
      source = replaceOnce(source, "export async function runRpcMode(runtimeHost) {\n    takeOverStdout();",
        "export async function runRpcMode(runtimeHost, transport) {");
      source = replaceOnce(source, "writeRawStdout(serializeJsonLine(obj));", "transport.write(serializeJsonLine(obj));");
      source = replaceOnce(source, "writeDiagnosticsToStderr(runtimeHost.takeUnreportedDiagnostics());", "runtimeHost.takeUnreportedDiagnostics();");
      source = replaceOnce(source, source.slice(source.indexOf("    const registerSignalHandlers = "), source.indexOf("    // Handle a single command")),
        "    await rebindSession();\n");
      source = replaceOnce(source, source.slice(source.indexOf("    let detachInput = "), source.indexOf("    /**\n     * Shut down if an extension requested")),
        `    async function shutdown() {
        if (shuttingDown) return;
        shuttingDown = true;
        unsubscribe?.();
        unsubscribeBackpressure?.();
        await runtimeHost.dispose();
    }
`);
      source = replaceOnce(source, source.slice(source.indexOf("    const onInputEnd = "), source.indexOf("\n}\n//# sourceMappingURL")),
        "    inputReady = true;\n    checkShutdownRequested();\n    return { handleInputLine, close: shutdown };");
      return { contents: source, loader: "js" };
    });
  },
};
