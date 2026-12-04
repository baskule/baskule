import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { countingProxy, metricsPath, trafficDelta } from "./proxy.mjs";
import { distribution } from "./stats.mjs";

test("reports the middle pair, nearest-rank p95, and full spread without mutating samples", () => {
  const values = [10, 4, 1, 7];
  assert.deepEqual(distribution(values), { median: 5.5, p95: 10, min: 1, max: 10, n: 4 });
  assert.deepEqual(values, [10, 4, 1, 7]);
  assert.deepEqual(distribution([5]), { median: 5, p95: 5, min: 5, max: 5, n: 1 });
  assert.equal(distribution(Array.from({ length: 20 }, (_, i) => i + 1)).p95, 19);
  assert.throws(() => distribution([]), /finite samples/);
  assert.throws(() => distribution([5, NaN]), /finite samples/);
});

async function listen(server) {
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  return `http://127.0.0.1:${server.address().port}`;
}

test("forwards the signed host, opaque path and bodies, and counts only S3 traffic", async (t) => {
  const seen = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push([req.method, req.url, req.headers.host, req.headers.authorization, Buffer.concat(chunks).toString()]);
    if (req.method === "HEAD") res.writeHead(404).end();
    else {
      res.writeHead(200, { "etag": '"opaque-etag"' });
      res.write("reply");
      res.end(" body");
    }
  });
  const upstreamUrl = await listen(upstream);
  t.after(() => upstream.close());
  const proxy = countingProxy(new URL(upstreamUrl));
  const proxyUrl = await listen(proxy);
  t.after(() => proxy.close());

  const stats = () => fetch(proxyUrl + metricsPath).then((response) => response.json());
  const before = await stats();
  assert.deepEqual(before, { inFlight: 0, verbs: {} });
  const path = "/b%75cket/key%2fpart?uploadId=a%2Bb";
  const response = await fetch(proxyUrl + path, { method: "PUT", headers: { authorization: "test-signature" }, body: "café" });
  assert.equal(response.headers.get("etag"), '"opaque-etag"');
  assert.equal(await response.text(), "reply body");
  assert.equal((await fetch(proxyUrl + path, { method: "HEAD" })).status, 404);
  assert.deepEqual(seen, [
    ["PUT", path, new URL(proxyUrl).host, "test-signature", "café"],
    ["HEAD", path, new URL(proxyUrl).host, undefined, ""],
  ]);
  assert.deepEqual(trafficDelta(before, await stats()), {
    PUT: { requests: 1, requestBytes: 5, responseBytes: 10, httpErrors: 0, streamErrors: 0 },
    HEAD: { requests: 1, requestBytes: 0, responseBytes: 0, httpErrors: 1, streamErrors: 0 },
  });
});
