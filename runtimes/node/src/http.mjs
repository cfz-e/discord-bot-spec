// The HTTP side (requirements v1 §3, js-module v1 §3.2 fetch): a node:http server that passes
// requests matching a declared route to `app.fetch` unchanged and streams the response back.
//
// - Route matching follows §3.1 on the path as received: case-sensitive, before percent-decoding;
//   "." / ".." segments (also as %2e), percent-encoded "/" or "\", backslashes and empty interior
//   segments never match.
// - The WHATWG URL handed to the bot must have exactly the received path; a request whose path the
//   URL parser would rewrite is refused, so the bot never sees a different path than the one that
//   was matched.
// - /gateway-events is never reachable from outside: Gateway events arrive only through the
//   in-process forwarder (a private channel, requirements v1 §3), even when a "/*" route would
//   match the path.
// - Headers the bot sees: hop-by-hop headers and every header named in Connection are removed
//   (RFC 9110 §7.6.1), and Host is the public URL's host, so the bot never builds links from a
//   client-chosen Host.
// - Limits: at most `maxConnections` open connections (default 1024; more are refused by
//   node:http) and at most `maxConcurrentRequests` requests in progress at the bot (default 256;
//   more get 503 with Retry-After).
import { createServer } from "node:http";
import { once } from "node:events";
import { errorMessage } from "./util.mjs";

export const GATEWAY_EVENTS_PATH = "/gateway-events";

// Hop-by-hop headers (RFC 9110 §7.6.1) are connection-specific and not passed through.
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "transfer-encoding", "te", "trailer", "upgrade"]);
export const HTTP_DEFAULTS = Object.freeze({ maxConnections: 1024, maxConcurrentRequests: 256 });
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

/** The path of a request target if it may match a route (§3.1), else null. */
export function requestPath(target) {
  if (typeof target !== "string" || !target.startsWith("/")) return null; // absolute-form, "*"
  const q = target.indexOf("?");
  const path = q < 0 ? target : target.slice(0, q);
  if (path.includes("#") || path.includes("\\") || /%(2f|5c)/i.test(path)) return null;
  const segments = path.split("/").slice(1);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === "" && i !== segments.length - 1) return null; // "//"
    const dots = seg.replace(/%2e/gi, ".");
    if (dots === "." || dots === "..") return null;
  }
  return path;
}

/** True for paths reserved for the in-process forwarder. */
export function isGatewayEventsPath(path) {
  // Conservative: compare case-insensitively and with percent-encoded unreserved characters
  // decoded, so no spelling a bot's own router might normalize reaches it.
  const p = path
    .replace(/%([0-9a-f]{2})/gi, (all, hex) => {
      const ch = String.fromCharCode(parseInt(hex, 16));
      return /[A-Za-z0-9\-._~]/.test(ch) ? ch : all;
    })
    .toLowerCase();
  return p === GATEWAY_EVENTS_PATH || p.startsWith(`${GATEWAY_EVENTS_PATH}/`);
}

function patternMatches(pattern, path) {
  if (pattern.endsWith("/*")) return path.startsWith(pattern.slice(0, -1));
  return pattern === path;
}

/**
 * §3.1 matching. Returns { route } for a match, { status: 405, allow } when a route has the path
 * but not the method, { status: 404 } otherwise. GET implies HEAD.
 */
export function matchRoute(routes, method, path) {
  const allow = new Set();
  for (const route of routes) {
    if (!patternMatches(route.path, path)) continue;
    const methods = new Set(route.methods);
    if (methods.has("GET")) methods.add("HEAD");
    if (methods.has(method)) return { route };
    for (const m of methods) allow.add(m);
  }
  if (allow.size > 0) return { status: 405, allow: [...allow].join(", ") };
  return { status: 404 };
}

function plain(res, status, extra = {}) {
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...extra });
  res.end(`${status}\n`);
}

class TooLarge extends Error {}

async function readBody(req, max) {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > max) throw new TooLarge();
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > max) throw new TooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

/** Lower-cased header names listed in the Connection header(s) (RFC 9110 §7.6.1). */
function connectionOptions(rawHeaders) {
  const names = new Set();
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() !== "connection") continue;
    for (const token of String(rawHeaders[i + 1]).split(",")) {
      const t = token.trim().toLowerCase();
      if (t) names.add(t);
    }
  }
  return names;
}

function requestHeaders(rawHeaders, host) {
  const headers = new Headers();
  const listed = connectionOptions(rawHeaders);
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || listed.has(lower) || lower === "host") continue;
    try {
      headers.append(name, rawHeaders[i + 1]);
    } catch {
      // node:http has already validated header syntax; anything Headers still refuses is dropped
    }
  }
  headers.set("host", host);
  return headers;
}

async function writeResponse(req, res, response) {
  const headers = {};
  for (const [name, value] of response.headers) {
    if (name === "set-cookie" || HOP_BY_HOP.has(name)) continue;
    headers[name] = value;
  }
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) headers["set-cookie"] = cookies;
  res.writeHead(response.status, headers);
  if (req.method === "HEAD" || !response.body) {
    if (response.body) await response.body.cancel().catch(() => {});
    res.end();
    return;
  }
  // Stream the body unchanged (responses may be streamed for minutes).
  for await (const chunk of response.body) {
    if (res.destroyed) break;
    if (!res.write(chunk)) {
      // events.once() keeps the listeners of the event that did not fire; the signal removes them
      // when the wait is over, so a long stream to a slow client does not pile them up on `res`.
      // The once() that is aborted rejects with an AbortError; the race has settled by then and
      // ignores it.
      const waited = new AbortController();
      try {
        await Promise.race([once(res, "drain", { signal: waited.signal }), once(res, "close", { signal: waited.signal })]);
      } finally {
        waited.abort();
      }
    }
  }
  res.end();
}

/**
 * Creates the server. `getApp()` returns the bot's app; `publicUrl` is the deployment origin.
 */
export function createHttpServer({ routes, publicUrl, getApp, log, background, maxBodyBytes = 1024 * 1024, requestTimeoutMs = 60_000, maxConnections = HTTP_DEFAULTS.maxConnections, maxConcurrentRequests = HTTP_DEFAULTS.maxConcurrentRequests }) {
  const publicURL = new URL(publicUrl);
  const origin = publicURL.origin;
  const host = publicURL.host;
  let active = 0;
  let busyWarnedAt = -Infinity;

  async function handle(req, res) {
    const started = Date.now();
    const path = requestPath(req.url);
    if (path === null || !METHODS.has(req.method) || isGatewayEventsPath(path)) return plain(res, 404);
    const match = matchRoute(routes, req.method, path);
    if (!match.route) return plain(res, match.status, match.allow ? { allow: match.allow } : {});

    // The URL the bot sees: the public origin plus the received target, unchanged.
    let url;
    try {
      url = new URL(`${origin}${req.url}`);
    } catch {
      return plain(res, 400);
    }
    if (url.origin !== origin || url.pathname !== path) return plain(res, 400);

    if (active >= maxConcurrentRequests) {
      if (Date.now() - busyWarnedAt > 60_000) {
        busyWarnedAt = Date.now();
        log.warn("too many concurrent requests, answering 503", { maxConcurrentRequests });
      }
      return plain(res, 503, { "retry-after": "1" });
    }
    active += 1;
    try {
      await handleRoute(req, res, url, path, started);
    } finally {
      active -= 1;
    }
  }

  async function handleRoute(req, res, url, path, started) {

    let body;
    if (req.method !== "GET" && req.method !== "HEAD") {
      try {
        body = await readBody(req, maxBodyBytes);
      } catch (err) {
        if (err instanceof TooLarge) {
          // Answer, then drop the connection instead of reading the rest of the body.
          res.on("finish", () => req.socket?.destroy());
          plain(res, 413, { connection: "close" });
          return;
        }
        return void res.destroy();
      }
    }

    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort(new Error("client disconnected"));
    });
    const request = new Request(url, {
      method: req.method,
      headers: requestHeaders(req.rawHeaders, host),
      body: body && body.length > 0 ? body : undefined,
      signal: abort.signal,
    });

    let response;
    try {
      // js-module v1 §3.3: `ctx.waitUntil` when the runtime keeps background work running.
      response = await (background ? getApp().fetch(request, background.context()) : getApp().fetch(request));
      if (!(response instanceof Response)) throw new TypeError("app.fetch did not resolve to a Response");
    } catch (err) {
      // js-module v1 §3.2: 500, logged without the request body (or the query string).
      log.error("app.fetch failed", { method: req.method, path, error: errorMessage(err) });
      return plain(res, 500);
    }
    try {
      await writeResponse(req, res, response);
    } catch (err) {
      log.warn("response stream failed", { method: req.method, path, error: errorMessage(err) });
      res.destroy();
    }
    // requirements v1 §3: no request bodies or query strings in logs.
    log.debug("http", { method: req.method, path, status: response.status, ms: Date.now() - started });
  }

  const server = createServer({ insecureHTTPParser: false, requestTimeout: requestTimeoutMs }, (req, res) => {
    handle(req, res).catch((err) => {
      log.error("http handler error", { error: errorMessage(err) });
      plain(res, 500);
    });
  });
  server.headersTimeout = Math.min(30_000, requestTimeoutMs);
  server.keepAliveTimeout = 5_000;
  server.maxConnections = maxConnections;
  return server;
}
