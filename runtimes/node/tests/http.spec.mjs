import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { test } from "node:test";
import { createHttpServer, createLogger, matchRoute, requestPath } from "../src/index.mjs";
import { isGatewayEventsPath } from "../src/http.mjs";
import { createBackground } from "../src/background.mjs";
import { collectLogs } from "./helpers.mjs";

const ROUTES = [
  { path: "/interactions", methods: ["POST"], role: "discord-interactions" },
  { path: "/gateway-events", methods: ["POST"], role: "gateway-events" },
  { path: "/settings", methods: ["GET", "POST"] },
  { path: "/settings/*", methods: ["GET", "POST"] },
];

test("requestPath: §3.1 paths that never match", () => {
  assert.equal(requestPath("/a/b?x=1"), "/a/b");
  assert.equal(requestPath("/"), "/");
  assert.equal(requestPath("/a/"), "/a/");
  for (const bad of ["/a/../b", "/a/./b", "/..", "/a/%2e%2e/b", "/a/%2E/b", "/a/.%2e/b", "/a%2fb", "/a%2Fb", "/a%5cb", "/a\\b", "//a", "/a//b", "http://x/a", "*", ""]) {
    assert.equal(requestPath(bad), null, bad);
  }
  // Dots inside a segment are fine.
  assert.equal(requestPath("/a/..b/c.d"), "/a/..b/c.d");
});

test("matchRoute: exact, prefix, GET implies HEAD, case-sensitive, 405", () => {
  assert.equal(matchRoute(ROUTES, "POST", "/interactions").route.path, "/interactions");
  assert.equal(matchRoute(ROUTES, "GET", "/settings").route.path, "/settings");
  assert.equal(matchRoute(ROUTES, "HEAD", "/settings").route.path, "/settings");
  assert.equal(matchRoute(ROUTES, "GET", "/settings/a/b").route.path, "/settings/*");
  assert.equal(matchRoute(ROUTES, "GET", "/settings/").route.path, "/settings/*");
  assert.equal(matchRoute(ROUTES, "GET", "/settingsx").status, 404);
  assert.equal(matchRoute(ROUTES, "GET", "/Settings").status, 404);
  const m = matchRoute(ROUTES, "PUT", "/settings");
  assert.equal(m.status, 405);
  assert.match(m.allow, /GET/);
  assert.equal(matchRoute([{ path: "/*", methods: ["GET"] }], "GET", "/anything/at/all").route.path, "/*");
  assert.equal(matchRoute([{ path: "/a/*", methods: ["GET"] }], "GET", "/a").status, 404);
});

test("gateway-events spellings are all reserved", () => {
  for (const p of ["/gateway-events", "/Gateway-Events", "/gateway%2Devents", "/%67ateway-events", "/gateway-events/", "/gateway-events/x"]) assert.equal(isGatewayEventsPath(p), true, p);
  assert.equal(isGatewayEventsPath("/gateway-eventsx"), false);
});

function raw(port, { method = "GET", path = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function serve(t, routes, fetchImpl, opts = {}) {
  const logs = collectLogs();
  const app = { fetch: fetchImpl };
  const server = createHttpServer({ routes, publicUrl: "https://bot.example.test", getApp: () => app, log: createLogger({ write: logs.write, level: "debug" }), ...opts });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  return { port: server.address().port, logs };
}

test("requests reach the bot unchanged and responses come back unchanged", async (t) => {
  const seen = [];
  const { port, logs } = await serve(t, ROUTES, async (req) => {
    seen.push({ method: req.method, url: req.url, headers: Object.fromEntries(req.headers), body: Buffer.from(await req.arrayBuffer()) });
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("part1-"));
        c.enqueue(new TextEncoder().encode("part2"));
        c.close();
      },
    });
    const headers = new Headers({ "content-type": "text/plain", "x-bot": "1" });
    headers.append("set-cookie", "a=1; Path=/; HttpOnly");
    headers.append("set-cookie", "b=2; Path=/");
    return new Response(stream, { status: 201, headers });
  });
  const bytes = Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x20, 0x31, 0x7d, 0xff, 0x00]);
  const res = await raw(port, { method: "POST", path: "/interactions?code=one-time-secret", headers: { "x-signature-ed25519": "abc", cookie: "s=1", origin: "https://discord.com", "content-type": "application/json" }, body: bytes });
  assert.equal(res.status, 201);
  assert.equal(res.body.toString(), "part1-part2");
  assert.deepEqual(res.headers["set-cookie"], ["a=1; Path=/; HttpOnly", "b=2; Path=/"]);
  assert.equal(res.headers["x-bot"], "1");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].url, "https://bot.example.test/interactions?code=one-time-secret");
  assert.equal(seen[0].headers["x-signature-ed25519"], "abc");
  assert.equal(seen[0].headers.cookie, "s=1");
  assert.equal(seen[0].headers.origin, "https://discord.com");
  assert.deepEqual(seen[0].body, bytes);
  // The query string is never logged.
  assert.equal(logs.text().includes("one-time-secret"), false);
});

test("HEAD on a GET route reaches the bot as HEAD and returns no body", async (t) => {
  const methods = [];
  const { port } = await serve(t, ROUTES, async (req) => {
    methods.push(req.method);
    return new Response("body", { headers: { "x-a": "b" } });
  });
  const res = await raw(port, { method: "HEAD", path: "/settings" });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 0);
  assert.equal(res.headers["x-a"], "b");
  assert.deepEqual(methods, ["HEAD"]);
});

test("unmatched paths and methods do not reach the bot", async (t) => {
  let calls = 0;
  const { port } = await serve(t, ROUTES, async () => {
    calls++;
    return new Response("x");
  });
  assert.equal((await raw(port, { path: "/nope" })).status, 404);
  assert.equal((await raw(port, { path: "/settings/../interactions", method: "POST" })).status, 404);
  assert.equal((await raw(port, { path: "/settings/%2e%2e/interactions", method: "POST" })).status, 404);
  assert.equal((await raw(port, { path: "//settings" })).status, 404);
  const put = await raw(port, { path: "/settings", method: "PUT" });
  assert.equal(put.status, 405);
  assert.match(put.headers.allow, /POST/);
  assert.equal((await raw(port, { path: "http://bot.example.test/settings" })).status, 404);
  assert.equal(calls, 0);
});

test("/gateway-events is never reachable from outside, even under /*", async (t) => {
  let calls = 0;
  const { port } = await serve(t, [{ path: "/*", methods: ["GET", "POST"] }, { path: "/gateway-events", methods: ["POST"], role: "gateway-events" }], async () => {
    calls++;
    return new Response("x");
  });
  for (const path of ["/gateway-events", "/Gateway-Events", "/%67ateway-events", "/gateway-events/", "/x/%2e%2e/gateway-events", "/x/../gateway-events"]) {
    assert.equal((await raw(port, { path, method: "POST", body: "{}" })).status, 404, path);
  }
  assert.equal((await raw(port, { path: "/other" })).status, 200);
  assert.equal(calls, 1);
});

test("a throwing bot answers 500; a body over the limit answers 413", async (t) => {
  const { port, logs } = await serve(
    t,
    ROUTES,
    async (req) => {
      if (req.method === "GET") throw new Error("bot failure");
      return new Response("ok");
    },
    { maxBodyBytes: 16 },
  );
  assert.equal((await raw(port, { path: "/settings" })).status, 500);
  assert.match(logs.text(), /app\.fetch failed/);
  assert.equal((await raw(port, { path: "/settings", method: "POST", body: "x".repeat(17) })).status, 413);
  assert.equal((await raw(port, { path: "/settings", method: "POST", body: "x".repeat(16) })).status, 200);
});

test("Host is the public URL's host; hop-by-hop headers and those named in Connection are removed", async (t) => {
  const seen = [];
  const { port } = await serve(t, ROUTES, async (req) => {
    seen.push(Object.fromEntries(req.headers));
    return new Response("ok");
  });
  const res = await raw(port, {
    path: "/settings",
    headers: { host: "evil.example", connection: "keep-alive, X-Secret-Hop, x-other", "x-secret-hop": "1", "x-other": "2", "keep-alive": "timeout=5", "proxy-authorization": "Basic abc", "x-kept": "3" },
  });
  assert.equal(res.status, 200);
  assert.equal(seen[0].host, "bot.example.test");
  for (const h of ["connection", "x-secret-hop", "x-other", "keep-alive", "proxy-authorization"]) assert.equal(seen[0][h], undefined, h);
  assert.equal(seen[0]["x-kept"], "3");
});

test("concurrent requests at the bot are capped (503) and maxConnections is set", async (t) => {
  const release = [];
  let calls = 0;
  const logs = collectLogs();
  const app = {
    fetch: () => {
      calls++;
      if (calls > 2) return new Response("ok");
      return new Promise((r) => release.push(() => r(new Response("ok"))));
    },
  };
  const server = createHttpServer({ routes: ROUTES, publicUrl: "https://bot.example.test", getApp: () => app, log: createLogger({ write: logs.write }), maxConcurrentRequests: 2, maxConnections: 7 });
  assert.equal(server.maxConnections, 7);
  assert.equal(createHttpServer({ routes: ROUTES, publicUrl: "https://bot.example.test", getApp: () => app, log: createLogger({ write: () => {} }) }).maxConnections, 1024);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const port = server.address().port;
  const a = raw(port, { path: "/settings" });
  const b = raw(port, { path: "/settings" });
  while (calls < 2) await new Promise((r) => setTimeout(r, 5));
  const c = await raw(port, { path: "/settings" });
  assert.equal(c.status, 503);
  assert.equal(c.headers["retry-after"], "1");
  assert.equal(calls, 2);
  assert.match(logs.text(), /too many concurrent requests/);
  for (const r of release) r();
  assert.equal((await a).status, 200);
  assert.equal((await b).status, 200);
  assert.equal((await raw(port, { path: "/settings" })).status, 200);
});

test("a long streamed response waiting for the client does not pile up listeners on the response", async (t) => {
  const CHUNKS = 24;
  const chunk = new Uint8Array(256 * 1024); // larger than the socket's buffer: every write waits for "drain"
  let res;
  let drains = 0;
  const closeListeners = [];
  const app = {
    fetch: async () => {
      let sent = 0;
      return new Response(
        new ReadableStream({
          pull(controller) {
            closeListeners.push(res.listenerCount("close"));
            if (sent++ < CHUNKS) controller.enqueue(chunk);
            else controller.close();
          },
        }),
      );
    },
  };
  const server = createHttpServer({ routes: ROUTES, publicUrl: "https://bot.example.test", getApp: () => app, log: createLogger({ write: () => {} }) });
  server.prependListener("request", (_req, r) => {
    res = r;
    r.on("drain", () => drains++);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const out = await raw(server.address().port, { path: "/settings" });
  assert.equal(out.status, 200);
  assert.equal(out.body.length, CHUNKS * chunk.length);
  assert.ok(drains > 10, `the response waited for "drain" ${drains} times`);
  // At most the one wait in progress adds a "close" listener; earlier waits left none behind.
  assert.ok(Math.max(...closeListeners) <= closeListeners[0] + 1, `"close" listeners while streaming: ${closeListeners.join(",")}`);
});

test("js-module v1 §3.3: fetch gets ctx.waitUntil and the response does not wait for the background work", async (t) => {
  let release;
  let ctxSeen;
  const background = createBackground({ log: createLogger({ write: () => {} }) });
  const { port } = await serve(
    t,
    ROUTES,
    async (_req, ctx) => {
      ctxSeen = ctx;
      ctx.waitUntil(new Promise((r) => (release = r)));
      return new Response("done");
    },
    { background },
  );
  const res = await raw(port, { path: "/settings" });
  assert.equal(res.status, 200);
  assert.equal(typeof ctxSeen?.waitUntil, "function");
  assert.equal(background.pending, 1);
  release();
  await background.drain();
  assert.equal(background.pending, 0);
});

test("without a background tracker, fetch is called with the request only", async (t) => {
  let args;
  const { port } = await serve(t, ROUTES, async (...a) => {
    args = a;
    return new Response("ok");
  });
  await raw(port, { path: "/settings" });
  assert.equal(args.length, 1);
});
