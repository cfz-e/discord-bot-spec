// Test helpers: fakes for timers, the Discord Gateway WebSocket and the Discord REST API, and a
// builder for temporary bot packages. Nothing here touches the network.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrationSha256 } from "../../../tools/index.mjs";

export const FIXTURE_BOT = fileURLToPath(new URL("./fixtures/fake-bot/index.mjs", import.meta.url));
export const BOT_USER_ID = "100000000000000050";
export const APP_ID = "100000000000000001";
export const VERIFY_KEY = "a".repeat(64);
export const TOKEN = "TEST-ONLY-bot-token.not.real.0123456789";

export function readVector(name) {
  return JSON.parse(readFileSync(fileURLToPath(new URL(`../../../test-vectors/${name}/v1.json`, import.meta.url)), "utf8"));
}

export const flush = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

export function tempDir(t, prefix = "rt") {
  const dir = mkdtempSync(join(tmpdir(), `dbr-${prefix}-`));
  t?.after?.(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows may still hold a SQLite file; leave it for the OS temp cleanup
    }
  });
  return dir;
}

/** Manual clock and timers: advance(ms) runs due callbacks in time order. */
export function createFakeTimers(start = 1_765_000_000_000) {
  let t = start;
  let nextId = 0;
  const tasks = new Map();
  const add = (fn, ms, every) => {
    const id = ++nextId;
    tasks.set(id, { at: t + Math.max(0, Number(ms) || 0), fn, every });
    return id;
  };
  const timers = {
    setTimeout: (fn, ms) => add(fn, ms, null),
    clearTimeout: (id) => tasks.delete(id),
    setInterval: (fn, ms) => add(fn, ms, Math.max(1, Number(ms) || 1)),
    clearInterval: (id) => tasks.delete(id),
  };
  async function advance(ms) {
    const end = t + ms;
    // Let callbacks queued before the call (e.g. a WebSocket close event) schedule their timers first.
    await flush();
    for (let guard = 0; guard < 100_000; guard++) {
      let pick = null;
      for (const [id, task] of tasks) {
        if (task.at > end) continue;
        if (!pick || task.at < pick[1].at || (task.at === pick[1].at && id < pick[0])) pick = [id, task];
      }
      if (!pick) break;
      const [id, task] = pick;
      t = Math.max(t, task.at);
      if (task.every) task.at += task.every;
      else tasks.delete(id);
      task.fn();
      await flush();
    }
    t = Math.max(t, end);
    await flush();
  }
  return { timers, now: () => t, advance, set: (v) => (t = v), pending: () => tasks.size };
}

/**
 * A WebSocket class whose instances the test drives as the server. With `closeHandshake: false`
 * the server never answers a client close, so close() fires no close event (a zombie peer); the
 * test can still fire one later with `emit("close", { code })`.
 */
export function fakeWebSocketClass({ closeHandshake = true } = {}) {
  class FakeWebSocket {
    static instances = [];
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.listeners = {};
      this.closed = null;
      FakeWebSocket.instances.push(this);
    }
    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    }
    emit(type, ev) {
      for (const fn of this.listeners[type] ?? []) fn(ev);
    }
    send(data) {
      if (this.closed) throw new Error("socket closed");
      this.sent.push(JSON.parse(data));
    }
    close(code = 1000) {
      if (this.closed) return;
      this.closed = { code, by: "client" };
      if (closeHandshake) queueMicrotask(() => this.emit("close", { code }));
    }
    serverSend(obj) {
      this.emit("message", { data: JSON.stringify(obj) });
    }
    serverSendRaw(text) {
      this.emit("message", { data: text });
    }
    serverClose(code) {
      if (this.closed) return;
      this.closed = { code, by: "server" };
      this.emit("close", { code });
    }
    static get last() {
      return FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    }
  }
  return FakeWebSocket;
}

/** A fetch that answers the Discord REST calls the runtime makes. Records every call. */
export function fakeDiscordFetch({ remaining = 1000, status = 200 } = {}) {
  const calls = [];
  const fn = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, headers: init.headers });
    if (status !== 200) return new Response("{}", { status });
    if (url.endsWith("/applications/@me")) return Response.json({ id: APP_ID, verify_key: VERIFY_KEY, name: "fake" });
    if (url.endsWith("/gateway/bot")) return Response.json({ url: "wss://gateway.example.test", shards: 1, session_start_limit: { total: 1000, remaining, reset_after: 30_000, max_concurrency: 1 } });
    return new Response("not found", { status: 404 });
  };
  fn.calls = calls;
  return fn;
}

export function collectLogs() {
  const lines = [];
  const write = (line) => lines.push(line);
  return { lines, write, parsed: () => lines.map((l) => JSON.parse(l)), text: () => lines.join("\n") };
}

export const EXAMPLE_RULES = [
  { name: "mention", events: ["MESSAGE_CREATE"], when: "has(d.guild_id) && ((has(d.mentions) && d.mentions.exists(m, m.id == bot.user_id)) || (has(d.mention_roles) && d.mention_roles.exists(r, r in bot.role_ids)))" },
  { name: "thread", events: ["MESSAGE_CREATE", "MESSAGE_UPDATE", "MESSAGE_DELETE", "MESSAGE_DELETE_BULK", "THREAD_DELETE"], when: 't == "THREAD_DELETE" ? d.id in bot.threads : (d.channel_id in bot.threads && (t != "MESSAGE_CREATE" || (has(d.guild_id) && !bot.threads[d.channel_id].archived))) || (t in ["MESSAGE_UPDATE", "MESSAGE_DELETE"] && d.id in bot.threads)' },
  { name: "dm", events: ["MESSAGE_CREATE", "MESSAGE_UPDATE", "MESSAGE_DELETE"], when: '!has(d.guild_id) && (t == "MESSAGE_CREATE" || d.channel_id in bot.dm_channels)' },
];

export function baseRequirements() {
  return {
    v: 1,
    kind: "js-module",
    version: "1.0.0",
    http: {
      routes: [
        { path: "/interactions", methods: ["POST"], role: "discord-interactions" },
        { path: "/gateway-events", methods: ["POST"], role: "gateway-events" },
        { path: "/oauth/callback", methods: ["GET"], role: "discord-oauth-callback" },
        { path: "/settings", methods: ["GET", "POST"] },
        { path: "/settings/*", methods: ["GET", "POST"] },
      ],
    },
    sql: { dialect: "sqlite", batchAtomic: true, migrations: [] },
    queue: { delivery: "at-least-once", maxDelaySeconds: 3600, maxPayloadBytes: 1024, minJobMinutes: 1, minAttempts: 3 },
    schedule: { cron: "*/5 * * * *" },
    gateway: { protocol: 1, intents: 37377, rules: EXAMPLE_RULES, tracking: { threads: { days: 30 }, dmChannels: { days: 30 } } },
    discord: { install: { guild: { scopes: ["bot", "applications.commands"], permissions: ["VIEW_CHANNEL", "SEND_MESSAGES"] } } },
  };
}

export function baseSchema() {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    required: ["discord", "publicBaseUrl", "masterKeys", "gateway", "apiKey"],
    properties: {
      discord: {
        type: "object",
        required: ["applicationId", "publicKey", "botToken", "oauthRedirectUri"],
        properties: {
          applicationId: { type: "string", pattern: "^[0-9]{1,20}$", "x-platform-filled": "discord.application.id" },
          publicKey: { type: "string", pattern: "^[0-9a-f]{64}$", "x-platform-filled": "discord.application.verify_key" },
          botToken: { type: "string", minLength: 1, "x-secret": true, "x-platform-filled": "discord.bot_token" },
          oauthRedirectUri: { type: "string", pattern: "^https://", "x-platform-filled": "discord.oauth.redirect_uri" },
          oauthClientSecret: { type: "string", minLength: 1, "x-secret": true },
        },
        additionalProperties: false,
      },
      publicBaseUrl: { type: "string", "x-platform-filled": "deployment.public_url" },
      masterKeys: {
        type: "array",
        minItems: 1,
        "x-secret": true,
        "x-generate": "versioned-key-32",
        items: { type: "object", required: ["version", "key"], properties: { version: { type: "integer", minimum: 1 }, key: { type: "string", pattern: "^[A-Za-z0-9+/]{43}=$" } }, additionalProperties: false },
      },
      sessionSecret: { type: "string", "x-secret": true, "x-generate": "random-32" },
      apiKey: { type: "string", minLength: 8, "x-secret": true },
      webhooks: { type: "object", additionalProperties: { type: "string", "x-secret": true } },
      gateway: {
        type: "object",
        required: ["publicKeys"],
        properties: { publicKeys: { type: "array", minItems: 1, items: { type: "string", pattern: "^[0-9a-f]{64}$" }, "x-platform-filled": "gateway.public_keys" } },
        additionalProperties: false,
      },
      greeting: { type: "string", default: "hi" },
      mustThrow: { type: "boolean" },
    },
    additionalProperties: false,
  };
}

/** Writes a bot package into `dir`. `migrations` = { "0001_x.sql": content }. */
export function writeBotPackage(dir, { requirements = baseRequirements(), schema = baseSchema(), migrations = {}, migrationList, packageJson, botSource } = {}) {
  mkdirSync(join(dir, "dist"), { recursive: true });
  mkdirSync(join(dir, "migrations"), { recursive: true });
  const list = Object.entries(migrations).map(([name, content]) => {
    writeFileSync(join(dir, "migrations", name), content);
    return { name, path: `migrations/${name}`, sha256: migrationSha256(content) };
  });
  const req = structuredClone(requirements);
  if (req.sql) req.sql.migrations = migrationList ?? list;
  writeFileSync(join(dir, "dist", "requirements.json"), JSON.stringify(req, null, 2));
  writeFileSync(join(dir, "dist", "config.schema.json"), JSON.stringify(schema, null, 2));
  writeFileSync(join(dir, "index.mjs"), botSource ?? readFileSync(FIXTURE_BOT, "utf8"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      packageJson ?? {
        name: "fake-bot",
        version: "1.0.0",
        type: "module",
        exports: { ".": { types: "./index.d.ts", import: "./index.mjs" }, "./requirements.json": "./dist/requirements.json", "./config.schema.json": "./dist/config.schema.json" },
      },
    ),
  );
  return dir;
}
