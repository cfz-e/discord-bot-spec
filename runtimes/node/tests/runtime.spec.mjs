import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { RuntimeError, startRuntime } from "../src/index.mjs";
import { APP_ID, BOT_USER_ID, TOKEN, VERIFY_KEY, collectLogs, fakeDiscordFetch, fakeWebSocketClass, flush, tempDir, writeBotPackage } from "./helpers.mjs";

const PUBLIC_URL = "https://bot.example.test";
const API_KEY = "operator-api-key-value";

function verifyGateway(publicKeyHex, req, body) {
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicKeyHex, "hex")]);
  return verify(null, Buffer.from(req.headers.get("x-gateway-timestamp") + body), createPublicKey({ key: spki, format: "der", type: "spki" }), Buffer.from(req.headers.get("x-gateway-signature-ed25519"), "hex"));
}

async function start(t, { hooks = {}, env = { BOT_SECRET_API_KEY: API_KEY }, config, pkgDir, dataDir, extra = {} } = {}) {
  globalThis.__fakeBotHooks = hooks;
  const dir = pkgDir ?? writeBotPackage(tempDir(t, "pkg"), { migrations: { "0001_init.sql": "CREATE TABLE seen (id TEXT PRIMARY KEY);" } });
  const data = dataDir ?? tempDir(t, "data");
  const logs = collectLogs();
  const WS = fakeWebSocketClass();
  const fetch = fakeDiscordFetch();
  const handle = await startRuntime({ packageDir: dir, dataDir: data, publicUrl: PUBLIC_URL, port: 0, env: { ...env, DISCORD_BOT_TOKEN: TOKEN }, config, fetch, WebSocket: WS, logWrite: logs.write, logLevel: "debug", ...extra });
  t.after(() => handle.close());
  return { handle, logs, WS, fetch, dir, data };
}

test("starts the bot: assembled config, ports, HTTP, jobs, Gateway events; no secret in the logs", async (t) => {
  let created;
  const gatewayRequests = [];
  const jobs = [];
  const hooks = {
    created: (config, ports) => (created = { config, ports }),
    fetch: async (req, ports) => {
      const url = new URL(req.url);
      if (url.pathname === "/gateway-events") {
        const body = await req.text();
        gatewayRequests.push({ req, body });
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/settings") {
        await ports.sql.execute("INSERT INTO seen (id) VALUES (?)", ["x"]);
        await ports.enqueue({ id: "job-1", type: "t", payload: { a: 1 } });
        ports.logger.log("info", `bot says ${created.config.apiKey}`, { token: created.config.discord.botToken });
        return Response.json({ ok: true });
      }
      return new Response("nope", { status: 404 });
    },
    handleJob: async (job) => jobs.push(job),
  };
  const { handle, logs, WS } = await start(t, { hooks, config: { greeting: "hello" } });

  // Configuration (config-schema v1 §5, §4, env secrets).
  const c = created.config;
  assert.equal(c.discord.applicationId, APP_ID);
  assert.equal(c.discord.publicKey, VERIFY_KEY);
  assert.equal(c.discord.botToken, TOKEN);
  assert.equal(c.discord.oauthRedirectUri, `${PUBLIC_URL}/oauth/callback`);
  assert.equal(c.publicBaseUrl, PUBLIC_URL);
  assert.deepEqual(c.gateway.publicKeys, [handle.signer.publicKeyHex]);
  assert.equal(c.apiKey, API_KEY);
  assert.equal(c.greeting, "hello");
  assert.equal(c.masterKeys.length, 1);
  // Ports (js-module v1 §4).
  const p = created.ports;
  assert.equal(typeof p.now(), "number");
  assert.equal(typeof p.sql.execute, "function");
  assert.equal(typeof p.enqueue, "function");
  assert.equal(typeof p.fetch, "function");
  assert.equal(typeof p.logger.log, "function");
  await assert.rejects(p.sleep(10_000, AbortSignal.abort(new Error("stop"))), /stop/);

  // HTTP.
  const res = await fetch(`${handle.url}/settings`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  for (let i = 0; i < 20 && jobs.length === 0; i++) await flush();
  assert.deepEqual(jobs, [{ id: "job-1", type: "t", payload: { a: 1 } }]);
  assert.equal((await fetch(`${handle.url}/gateway-events`, { method: "POST", body: "{}" })).status, 404);

  // Gateway: READY then a DM, delivered in-process and verifiable with the configured key.
  for (let i = 0; i < 10 && WS.instances.length === 0; i++) await flush();
  const ws = WS.last;
  ws.serverSend({ op: 10, d: { heartbeat_interval: 40_000 } });
  ws.serverSend({ op: 0, s: 1, t: "READY", d: { session_id: "s", resume_gateway_url: "wss://resume.example.test", user: { id: BOT_USER_ID }, application: { id: APP_ID } } });
  ws.serverSend({ op: 0, s: 2, t: "MESSAGE_CREATE", d: { id: "100000000000000301", channel_id: "100000000000000060", type: 0, content: "private words", author: { id: "100000000000000040" }, mentions: [] } });
  for (let i = 0; i < 20 && gatewayRequests.length === 0; i++) await flush();
  assert.equal(gatewayRequests.length, 1);
  const { req, body } = gatewayRequests[0];
  assert.equal(req.method, "POST");
  assert.equal(req.url, `${PUBLIC_URL}/gateway-events`);
  const env = JSON.parse(body);
  assert.equal(env.reason, "dm");
  assert.equal(env.app_id, APP_ID);
  assert.equal(verifyGateway(c.gateway.publicKeys[0], req, body), true);

  // No secret and no message content in any log line.
  const text = logs.text();
  for (const secret of [TOKEN, API_KEY, c.masterKeys[0].key]) assert.equal(text.includes(secret), false, "secret leaked into the log");
  assert.equal(text.includes("private words"), false);
  assert.match(text, /bot says \[REDACTED\]/);
  assert.match(text, /install link/);
});

test("generated values and the signing key are reused on the next start", async (t) => {
  const keys = [];
  const data = tempDir(t, "data");
  const pkgDir = writeBotPackage(tempDir(t, "pkg"));
  const hooks = { created: (config) => keys.push({ master: config.masterKeys[0].key, gw: config.gateway.publicKeys[0] }) };
  const a = await start(t, { hooks, data, dataDir: data, pkgDir, extra: { gateway: false } });
  await a.handle.close();
  await start(t, { hooks, dataDir: data, pkgDir, extra: { gateway: false } });
  assert.equal(keys.length, 2);
  assert.deepEqual(keys[0], keys[1]);
});

test("createApp throwing is a failed start whose message is masked", async (t) => {
  await assert.rejects(start(t, { config: { mustThrow: true } }), (err) => err instanceof RuntimeError && /createApp threw: .*mustThrow/.test(err.message));
});

test("an invalid configuration refuses to start, without showing secrets", async (t) => {
  await assert.rejects(start(t, { env: { BOT_SECRET_API_KEY: "short" } }), (err) => err instanceof RuntimeError && /\/apiKey failed minLength/.test(err.message) && !err.message.includes("short\n"));
  await assert.rejects(start(t, { config: { publicBaseUrl: "https://other.test" } }), /filled by the runtime/);
});

test("check mode validates and starts nothing", async (t) => {
  const { handle } = await start(t, { extra: { check: true } });
  assert.equal(handle.check, true);
});

test("a configuration file with a syntax error does not echo its content", async (t) => {
  const file = join(tempDir(t, "cfg"), "config.json");
  writeFileSync(file, '{"apiKey": "super-secret-value", oops}');
  await assert.rejects(start(t, { extra: { configFile: file } }), (err) => /not valid JSON/.test(err.message) && !err.message.includes("super-secret-value"));
});

test("the public URL must be an origin", async (t) => {
  await assert.rejects(start(t, { extra: { publicUrl: "https://bot.example.test/sub" } }), /origin only/);
});

test("the generated key version does not garble the log: the install link stays usable", async (t) => {
  const { logs } = await start(t, { extra: { gateway: false } });
  const link = logs.parsed().find((l) => l.msg === "install link");
  assert.equal(new URL(link.fields.url).searchParams.get("client_id"), APP_ID);
});

test("a missing module fails the check, before the data directory or a migration is touched", async (t) => {
  const pkgDir = writeBotPackage(tempDir(t, "pkg"));
  rmSync(join(pkgDir, "index.mjs"));
  await assert.rejects(start(t, { pkgDir, extra: { check: true } }), /exports\["\."\]/);
  await assert.rejects(start(t, { extra: { check: true, entry: "bundle" } }), /exports\["\.\/bundle"\]/);
});

test("during the shutdown the queue takes no new job while the other parts stop", async (t) => {
  const jobs = [];
  let endJob;
  let endRequest;
  const hooks = {
    fetch: async (req, ports) => {
      for (const id of ["a", "b"]) await ports.enqueue({ id, type: "t", payload: {} });
      return new Promise((r) => (endRequest = () => r(new Response("ok"))));
    },
    handleJob: (job) => {
      jobs.push(job.id);
      if (jobs.length === 1) return new Promise((r) => (endJob = r));
    },
  };
  const { handle } = await start(t, { hooks, extra: { gateway: false, jobConcurrency: 1 } });
  const response = fetch(`${handle.url}/settings`);
  while (!endJob || !endRequest) await flush();
  const closed = handle.close(); // waits for the open request before it stops the queue
  await flush();
  endJob();
  await flush(20);
  endRequest();
  await response;
  await closed;
  assert.deepEqual(jobs, ["a"]);
});
