// Nonvisual acceptance of the actual packaged app. All server data and profiles are disposable.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { globSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
const requireWeb = createRequire(new URL("../app/apps/web/package.json", import.meta.url));
const requireServer = createRequire(new URL("../app/apps/server/package.json", import.meta.url));
const { chromium } = requireWeb("playwright");
const { WebSocketServer } = requireServer("ws");
const runFile = promisify(execFile);
const startupTimeout = 60_000;
const directory = await mkdtemp(join(tmpdir(), "baskule-package-"));
const home = join(directory, "home");
const evidence = resolve(".run/desktop-verification");
await mkdir(evidence, { recursive: true });
await mkdir(home);
const server = createServer(async (request, response) => {
  response.setHeader("content-type", "application/json");
  const authenticated = request.headers.cookie?.includes("baskule.session_token=desktop-test");
  if (request.url === "/.well-known/baskule") return response.end(JSON.stringify({ product: "baskule", authentication: { mode: "authenticated", password: true, providers: [] } }));
  if (request.url === "/auth/sign-in/email") {
    assert.equal(request.headers.origin, origin);
    response.setHeader("set-cookie", "baskule.session_token=desktop-test; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600");
    return response.end("{}");
  }
  if (request.url === "/api/baskule/me" && authenticated) return response.end(JSON.stringify({ authentication: { mode: "authenticated", password: true, providers: [] }, user: { id: "desktop-user", name: "Desktop User", email: "desktop@example.test", role: "member" }, spaces: [] }));
  response.statusCode = 401;
  response.end('{"error":"unauthenticated"}');
});
const sockets = new WebSocketServer({ noServer: true });
sockets.on("connection", (socket) => { socket.send("native-cookie-ok"); socket.close(); });
server.on("upgrade", (request, socket, head) => {
  if (request.headers.origin !== origin || !request.headers.cookie?.includes("baskule.session_token=desktop-test")) return socket.destroy();
  sockets.handleUpgrade(request, socket, head, (websocket) => sockets.emit("connection", websocket));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const sourceMode = process.argv.includes("--source");
let executablePath;
let launchArgs;
if (sourceMode) {
  const requireDesktop = createRequire(new URL("../app/apps/desktop/package.json", import.meta.url));
  executablePath = requireDesktop("electron");
  launchArgs = ["--no-sandbox", resolve("app/apps/desktop/dist-electron/boot.cjs")];
} else {
  const artifact = globSync("desktop/release/*.AppImage").at(0);
  assert.ok(artifact, "Build desktop/build.sh first");
  execFileSync(resolve(artifact), ["--appimage-extract"], { cwd: directory, stdio: "ignore" });
  executablePath = join(directory, "squashfs-root/baskule");
  launchArgs = ["--no-sandbox"];
}
const env = { ...process.env, HOME: home, BASKULE_HOME: join(directory, "state"), XDG_CONFIG_HOME: join(directory, "config"), XDG_DATA_HOME: join(directory, "data"), T3CODE_TELEMETRY_ENABLED: "false", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", LANGUAGE: "en_US:en" };
delete env.ELECTRON_RUN_AS_NODE;
delete env.VITE_DEV_SERVER_URL;

// Packaged Electron disables the Node inspector, so attach to Chromium DevTools.
function waitForDevToolsEndpoint(child) {
  return new Promise((resolve, reject) => {
    child.stderr.pipe(process.stderr, { end: false });
    const lines = createInterface({ input: child.stderr });
    const timer = setTimeout(() => fail(new Error("Desktop DevTools did not open")), startupTimeout);
    const cleanUp = () => {
      clearTimeout(timer);
      lines.close();
      child.off("error", fail);
      child.off("exit", onExit);
    };
    const fail = (error) => {
      cleanUp();
      reject(error);
    };
    const onExit = (code, signal) => fail(new Error(`Desktop exited before DevTools opened (${code ?? signal})`));
    child.once("error", fail);
    child.once("exit", onExit);
    lines.on("line", (line) => {
      const endpoint = /^DevTools listening on (ws:\/\/\S+)$/.exec(line)?.[1];
      if (!endpoint) return;
      cleanUp();
      resolve(endpoint);
    });
  });
}

let child;
let browser;
const launch = async () => {
  child = spawn(executablePath, [...launchArgs, "--remote-debugging-port=0"], {
    env,
    stdio: ["ignore", "inherit", "pipe"],
  });
  const endpoint = await waitForDevToolsEndpoint(child);
  browser = await chromium.connectOverCDP(endpoint, { timeout: startupTimeout });
  const [context] = browser.contexts();
  assert.ok(context, "Desktop exposed no browser context");
  const page = context.pages()[0] ?? await context.waitForEvent("page", { timeout: startupTimeout });
  page.setDefaultTimeout(30_000);
  return page;
};

const stop = async () => {
  try {
    await browser?.close();
  } finally {
    browser = undefined;
    const running = child;
    child = undefined;
    if (running?.pid && running.exitCode === null && running.signalCode === null) {
      const exited = once(running, "exit");
      running.kill("SIGTERM");
      if (!(await Promise.race([exited, delay(10_000, null, { ref: false })]))) {
        running.kill("SIGKILL");
        await exited;
        throw new Error("Desktop did not exit after SIGTERM");
      }
    }
  }
};

try {
  let page = await launch();
  await page.getByRole("textbox", { name: "Server address or connection link" }).fill(origin);
  await page.screenshot({ path: join(evidence, "connect.png") });
  await page.getByRole("button", { name: "Review connection", exact: true }).click();
  await page.getByText(origin, { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.desktopBridge.getBaskuleServer()), null);
  await page.screenshot({ path: join(evidence, "connection-review.png") });
  await page.getByRole("button", { name: "Confirm connection", exact: true }).click();
  await page.getByRole("textbox", { name: "Email", exact: true }).fill("desktop@example.test");
  await page.screenshot({ path: join(evidence, "login.png") });
  await page.getByLabel("Password", { exact: true }).fill("test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((url) => url.pathname === "/");
  assert.equal(await page.evaluate(() => window.desktopBridge.getLocalEnvironmentEnabled()), false);
  assert.equal(await page.evaluate(() => window.location.protocol), "baskule:");
  assert.equal(await page.evaluate(async () => (await (await fetch("/api/baskule/me")).json()).user.id), "desktop-user");
  const socketMessage = await page.evaluate((origin) => new Promise((resolve, reject) => {
    const socket = new WebSocket(`${origin.replace("http:", "ws:")}/s/test/ws`);
    const timeout = setTimeout(() => { socket.close(); reject(new Error("Socket timed out")); }, 10_000);
    socket.onmessage = (event) => { clearTimeout(timeout); resolve(event.data); };
    socket.onerror = () => { clearTimeout(timeout); reject(new Error("Socket upgrade failed")); };
  }), origin);
  assert.equal(socketMessage, "native-cookie-ok");
  await stop();
  page = await launch();
  await page.waitForURL((url) => url.pathname === "/");
  assert.equal(await page.evaluate(async () => (await (await fetch("/api/baskule/me")).json()).user.id), "desktop-user");
  assert.equal(await page.evaluate(() => window.desktopBridge.getBaskuleServer()), origin);
  const link = `baskule://connect?server=${encodeURIComponent(origin)}`;
  await runFile(executablePath, [...launchArgs, link], { env, timeout: startupTimeout }).catch((error) => {
    // The second process interrupts startup after handing the link to the running app.
    if (error.code !== 130) throw error;
  });
  const connectionDialog = page.getByRole("dialog");
  await connectionDialog.getByRole("button", { name: "Review connection", exact: true }).click();
  await connectionDialog.getByText(origin, { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.desktopBridge.getBaskuleServer()), origin);
  await page.screenshot({ path: join(evidence, "connection-link.png") });
  await connectionDialog.getByRole("button", { name: "Confirm connection", exact: true }).click();
  await connectionDialog.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.desktopBridge.getBaskuleServer()), origin);
  console.log(`${sourceMode ? "Source" : "Packaged"} desktop: bundled renderer, native IPC, server discovery, sign-in, space WebSocket cookies, and restart persistence passed.`);
} finally {
  try {
    await stop();
  } finally {
    sockets.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
}
