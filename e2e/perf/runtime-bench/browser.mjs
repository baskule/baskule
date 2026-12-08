import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { until } from "./control.mjs";

export async function launchBrowser(directory, network) {
  if (!network) return chromium.launch({ executablePath: chromium.executablePath() });
  const executablePath = join(directory, "chromium-in-edge-network");
  const quote = (arg) => `'${arg.replaceAll("'", "'\\''")}'`;
  await writeFile(executablePath, `#!/bin/sh\nexec nsenter --net=${quote(network.namespace)} -- ${quote(chromium.executablePath())} "$@"\n`, { mode: 0o700 });
  return chromium.launch({ executablePath, args: network.spki ? [`--ignore-certificate-errors-spki-list=${network.spki}`] : [] });
}

export async function watchThread(browser, product, space, threadId, evidence, reply, label = "initial") {
  const context = await browser.newContext();
  const page = await context.newPage();
  const requests = new Map();
  const sockets = [];
  const upgrades = new Map();
  const marks = {};
  const file = join(evidence, `browser-${label}-${threadId.replaceAll(/[^\w-]/g, "-")}`);
  const start = performance.now();
  const offset = (at) => Math.round((at - start) * 100) / 100;
  const mark = (name) => { marks[name] = offset(performance.now()); };
  const failures = (since = start) => ({
    http: [...requests.values(), ...upgrades.values()]
      .filter(({ startedAt, status }) => startedAt >= since && status >= 400)
      .map(({ pathname, status }) => ({ pathname, status })),
    network: [...requests.values()]
      .filter(({ startedAt, error }) => startedAt >= since && error)
      .map(({ pathname, error }) => ({ pathname, error })),
    sockets: sockets.filter(({ openedAt, errorAt }) => openedAt >= since && errorAt !== undefined).length,
  });
  const save = (error) => writeFile(`${file}.json`, JSON.stringify({
    startedAt: performance.timeOrigin + start, marks, error, failures: failures(),
    requests: [...requests.values(), ...upgrades.values()].map(({ startedAt, responseAt, endedAt, ...request }) => ({
      ...request, startMs: offset(startedAt), responseMs: responseAt === undefined ? undefined : offset(responseAt),
      endMs: endedAt === undefined ? undefined : offset(endedAt),
    })),
    sockets: sockets.map(({ openedAt, readyAt, closedAt, errorAt, ...socket }) => ({
      ...socket, openedMs: offset(openedAt), readyMs: readyAt === undefined ? undefined : offset(readyAt),
      closedMs: closedAt === undefined ? undefined : offset(closedAt), errorMs: errorAt === undefined ? undefined : offset(errorAt),
    })),
  }, null, 2), { mode: 0o600 });
  try {
    await context.addCookies(product.browserCookies);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Performance.enable");
    cdp.on("Network.webSocketFrameReceived", ({ requestId, response }) => {
      if (response.opcode !== 8) return;
      const request = upgrades.get(requestId);
      const payload = Buffer.from(response.payloadData, "base64");
      if (request && payload.length >= 2) request.closeCode = payload.readUInt16BE();
    });
    cdp.on("Network.webSocketCreated", ({ requestId, url }) => {
      upgrades.set(requestId, { pathname: new URL(url).pathname, type: "websocket", method: "GET", startedAt: performance.now() });
    });
    cdp.on("Network.webSocketHandshakeResponseReceived", ({ requestId, response }) => {
      const request = upgrades.get(requestId);
      if (request) Object.assign(request, { status: response.status, responseAt: performance.now(), endedAt: performance.now() });
    });
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      requests.set(request, {
        pathname, method: request.method(), type: request.resourceType(), startedAt: performance.now(),
      });
    });
    page.on("requestfinished", (request) => {
      const attempt = requests.get(request);
      if (attempt) Object.assign(attempt, { endedAt: performance.now(), timing: request.timing() });
    });
    page.on("response", (response) => {
      const request = requests.get(response.request());
      if (request) Object.assign(request, { status: response.status(), responseAt: performance.now() });
    });
    page.on("requestfailed", (request) => {
      const attempt = requests.get(request);
      if (attempt) Object.assign(attempt, { endedAt: performance.now(), error: request.failure()?.errorText });
    });
    page.on("websocket", (socket) => {
      const pathname = new URL(socket.url()).pathname;
      const attempt = { pathname, openedAt: performance.now(), frames: [] };
      sockets.push(attempt);
      const threadRequests = new Set();
      const frame = (direction, payload) => {
        try {
          const parsed = JSON.parse(String(payload));
          for (const { _tag: tag, id, requestId, tag: method } of Array.isArray(parsed) ? parsed : [parsed]) {
            attempt.frames.push({ direction, tag, method, id: requestId ?? id, atMs: offset(performance.now()) });
            if (direction === "sent" && method === "orchestration.subscribeThread") threadRequests.add(id);
            if (direction === "received" && tag === "Chunk" && threadRequests.has(requestId ?? id)) {
              attempt.readyAt ??= performance.now();
            }
          }
        } catch { /* The trace needs RPC labels only. */ }
      };
      socket.on("framesent", ({ payload }) => frame("sent", payload));
      socket.on("framereceived", ({ payload }) => frame("received", payload));
      socket.on("close", () => { attempt.closedAt = performance.now(); });
      socket.on("socketerror", () => { attempt.errorAt = performance.now(); });
    });

    mark("navigationMs");
    const response = await page.goto(product.target, { waitUntil: "domcontentloaded" });
    mark("domObservedMs");
    assert(response?.ok(), `Browser navigation returned ${response?.status()}`);
    const sidebar = page.getByRole("button", { name: "Toggle main sidebar", includeHidden: true }).first();
    if (await sidebar.getAttribute("aria-pressed") !== "true") await sidebar.click();
    const listEntry = page.locator(`[data-thread-id="${threadId}"]`);
    await listEntry.waitFor({ timeout: 90_000 });
    mark("listMs");
    const runtimeMetrics = Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics
      .filter(({ name }) => ["ScriptDuration", "V8CompileDuration", "TaskDuration", "LayoutDuration"].includes(name))
      .map(({ name, value }) => [name, value * 1_000]));
    const criticalResources = await page.evaluate(() => performance.getEntriesByType("resource")
      .filter((entry) => new URL(entry.name).pathname.endsWith(".js"))
      .map(({ name, startTime, responseStart, responseEnd, transferSize, encodedBodySize, decodedBodySize }) => ({
        pathname: new URL(name).pathname, startTime, responseStart, responseEnd, transferSize, encodedBodySize, decodedBodySize,
      })));
    const composer = page.locator('[contenteditable="true"]').first();
    await listEntry.press("Enter");
    mark("clickMs");
    await page.waitForURL((url) => decodeURIComponent(url.pathname.split("/").at(-1)) === threadId);
    await composer.waitFor({ timeout: 90_000 });
    if (reply) await page.locator('[data-message-role="assistant"]').filter({ hasText: reply }).waitFor({ timeout: 90_000 });
    const navigation = await page.evaluate(() => {
      const [entry] = performance.getEntriesByType("navigation");
      return { ttfbMs: entry.responseStart, htmlMs: entry.responseEnd, domMs: entry.domContentLoadedEventEnd, protocol: entry.nextHopProtocol };
    });
    const threadSockets = () => sockets.filter(({ pathname }) => pathname === `/s/${space}/ws`);
    const ready = () => threadSockets().some(({ readyAt, closedAt }) => readyAt !== undefined && closedAt === undefined);
    await until("browser thread subscription", ready, 90_000);
    mark("threadMs");

    return {
      startup: { ...navigation, ...marks, listMs: marks.listMs - marks.navigationMs, threadMs: marks.threadMs - marks.navigationMs,
        runtimeMetrics, criticalResources, failures: failures() },
      async recovery(started) {
        await until("browser thread subscription after failover", ready, 90_000);
        const offsets = (attempt) => Object.fromEntries(Object.entries(attempt).map(([key, at]) => [key, at - started]));
        const tracked = threadSockets();
        const outagesMs = tracked.flatMap(({ closedAt, readyAt }, index) => {
          if (readyAt === undefined || closedAt === undefined || closedAt < started) return [];
          const next = tracked.slice(index + 1).find((attempt) => attempt.readyAt !== undefined);
          return next ? [Math.max(0, next.readyAt - closedAt)] : [];
        });
        const reconnectRequests = Array.from(requests.values())
          .filter(({ pathname, startedAt }) => startedAt >= started && (pathname.startsWith(`/s/${space}/`) || pathname === "/api/baskule/me"))
          .map(({ pathname, status, startedAt, responseAt, endedAt }) => ({
            pathname, status, ...offsets({ startedAt, ...(responseAt === undefined ? {} : { responseAt }), ...(endedAt === undefined ? {} : { endedAt }) }),
          }));
        return { outagesMs, maxOutageMs: Math.max(0, ...outagesMs),
          sockets: tracked.map(({ openedAt, readyAt, closedAt, errorAt }) => offsets(Object.fromEntries(
            Object.entries({ openedAt, readyAt, closedAt, errorAt }).filter(([, value]) => value !== undefined),
          ))), reconnectRequests, failures: failures(started) };
      },
      async reloadList() {
        const reloadStart = performance.now();
        const response = await page.goto(product.target, { waitUntil: "commit" });
        assert(response?.ok(), `Browser reload returned ${response?.status()}`);
        await listEntry.waitFor({ timeout: 90_000 });
        return { listMs: performance.now() - reloadStart, failures: failures(reloadStart) };
      },
      close: async () => {
        try { await save(); }
        finally { await context.close(); }
      },
    };
  } catch (error) {
    await save(error.message);
    await page.screenshot({ path: `${file}.png`, timeout: 5_000 })
      .catch(() => {});
    await context.close();
    throw error;
  }
}
