import http from "node:http";
import { pathToFileURL } from "node:url";

export const metricsPath = "/_runtime-bench/s3";

export function countingProxy(upstream) {
  const totals = {};
  let inFlight = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === metricsPath) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ inFlight, verbs: totals }));
      return;
    }

    const count = totals[req.method] ??= { requests: 0, requestBytes: 0, responseBytes: 0, httpErrors: 0, streamErrors: 0 };
    count.requests++;
    inFlight++;
    let completed = false;
    res.once("finish", () => { completed = true; });
    res.once("close", () => {
      if (!completed) count.streamErrors++;
      inFlight--;
    });

    // Keep the signed Host header and raw escaped path when forwarding SigV4 requests.
    const out = http.request(upstream, { method: req.method, path: req.url, headers: req.headers }, (response) => {
      if (response.statusCode >= 400) count.httpErrors++;
      res.writeHead(response.statusCode, response.headers);
      response.on("data", (chunk) => { count.responseBytes += chunk.length; });
      response.once("error", (error) => res.destroy(error));
      response.pipe(res);
    });
    req.on("data", (chunk) => { count.requestBytes += chunk.length; });
    req.once("aborted", () => out.destroy());
    res.once("close", () => { if (!completed) out.destroy(); });
    out.once("error", () => {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else {
        count.streamErrors++;
        res.writeHead(502).end();
      }
    });
    out.setTimeout(60_000, () => out.destroy(new Error("S3 upstream timed out")));
    req.pipe(out);
  });
  return server;
}

export function trafficDelta(before, after) {
  return Object.fromEntries(Object.entries(after.verbs).map(([verb, counts]) => [
    verb,
    Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, value - (before.verbs[verb]?.[key] ?? 0)])),
  ]));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  countingProxy(new URL(process.argv[2])).listen(Number(process.argv[3] ?? 47093), "0.0.0.0");
}
