import assert from "node:assert/strict";
import { test } from "node:test";
import { createTracker, openDatabase, startRuntime } from "../src/index.mjs";
import { APP_ID, BOT_USER_ID, TOKEN, baseRequirements, collectLogs, fakeDiscordFetch, fakeWebSocketClass, flush, tempDir, writeBotPackage } from "./helpers.mjs";

// Watched channels: gateway filter rules v1 §4, §5; js-module v1 §4.7; requirements v1 §7.
const WATCH = { channels: { max: 3 } };
const A = "100000000000000011";
const B = "100000000000000012";
const C = "100000000000000013";
const D = "100000000000000014";

function memDb(t) {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  return db;
}

test("the watched list replaces the whole list, is in the bot variable and survives a new tracker", (t) => {
  const db = memDb(t);
  const tracker = createTracker({ db, watch: WATCH });
  tracker.setUser(BOT_USER_ID);
  assert.deepEqual(tracker.facts({}).watched_channels, []);
  tracker.setWatched([A, B]);
  assert.deepEqual(tracker.facts({}).watched_channels, [A, B]);
  tracker.setWatched([C]);
  assert.deepEqual(tracker.facts({}).watched_channels, [C]);
  assert.deepEqual(createTracker({ db, watch: WATCH }).facts({}).watched_channels, [C]);
  tracker.setWatched([]);
  assert.deepEqual(createTracker({ db, watch: WATCH }).facts({}).watched_channels, []);
});

test("events never change the watched list, and pruning keeps it", (t) => {
  const tracker = createTracker({ db: memDb(t), tracking: { threads: { days: 1 } }, watch: WATCH });
  tracker.setUser(BOT_USER_ID);
  tracker.setWatched([A]);
  tracker.apply("THREAD_DELETE", { id: A, guild_id: "100000000000000030" });
  tracker.apply("MESSAGE_CREATE", { id: "100000000000000900", channel_id: B, guild_id: "100000000000000030", author: { id: "100000000000000040" } });
  tracker.prune();
  assert.deepEqual(tracker.facts({}).watched_channels, [A]);
});

test("another bot user clears the watched list (§5: one bot's list is never visible to another)", (t) => {
  const db = memDb(t);
  const tracker = createTracker({ db, watch: WATCH });
  tracker.setUser(BOT_USER_ID);
  tracker.setWatched([A]);
  tracker.setUser("100000000000000051");
  assert.deepEqual(tracker.facts({}).watched_channels, []);
  assert.deepEqual(createTracker({ db, watch: WATCH }).facts({}).watched_channels, []);
});

test("a release with a lower max keeps the lowest ids; one without watch sees an empty list", (t) => {
  const db = memDb(t);
  createTracker({ db, watch: WATCH }).setWatched([C, A, B]);
  assert.deepEqual(createTracker({ db, watch: { channels: { max: 2 } } }).facts({}).watched_channels, [A, B]);
  const without = createTracker({ db });
  assert.deepEqual(without.facts({}).watched_channels, []);
  assert.throws(() => without.setWatched([A]), /not declared/);
});

function watchRequirements() {
  const r = baseRequirements();
  // A new array: baseRequirements shares EXAMPLE_RULES between calls.
  r.gateway.rules = [...r.gateway.rules, { name: "watched", events: ["MESSAGE_CREATE"], when: "has(d.guild_id) && d.channel_id in bot.watched_channels" }];
  r.gateway.watch = WATCH;
  return r;
}

async function start(t, requirements) {
  let ports;
  const delivered = [];
  globalThis.__fakeBotHooks = {
    created: (_config, p) => (ports = p),
    fetch: async (req) => {
      if (new URL(req.url).pathname === "/gateway-events") delivered.push(JSON.parse(await req.text()));
      return new Response(null, { status: 204 });
    },
  };
  const dir = writeBotPackage(tempDir(t, "pkg"), { requirements });
  const data = tempDir(t, "data");
  const WS = fakeWebSocketClass();
  const handle = await startRuntime({ packageDir: dir, dataDir: data, publicUrl: "https://bot.example.test", port: 0, env: { BOT_SECRET_API_KEY: "operator-api-key-value", DISCORD_BOT_TOKEN: TOKEN }, fetch: fakeDiscordFetch(), WebSocket: WS, logWrite: collectLogs().write });
  t.after(() => handle.close());
  return { handle, ports, delivered, WS };
}

test("the gateway port is provided exactly when gateway.watch is declared", async (t) => {
  const { ports } = await start(t, baseRequirements());
  assert.equal(ports.gateway, undefined);
});

test("setWatchedChannels checks its argument and leaves the list unchanged when it rejects", async (t) => {
  const { handle, ports } = await start(t, watchRequirements());
  assert.equal(typeof ports.gateway.setWatchedChannels, "function");
  await ports.gateway.setWatchedChannels([A, A, B]);
  assert.deepEqual(handle.tracker.facts({}).watched_channels, [A, B], "duplicates removed");
  await assert.rejects(ports.gateway.setWatchedChannels("100000000000000011"), RangeError);
  await assert.rejects(ports.gateway.setWatchedChannels([A, 100000000000000012]), RangeError);
  await assert.rejects(ports.gateway.setWatchedChannels([A, "abc"]), RangeError);
  await assert.rejects(ports.gateway.setWatchedChannels([A, B, C, D]), RangeError);
  assert.deepEqual(handle.tracker.facts({}).watched_channels, [A, B]);
  await ports.gateway.setWatchedChannels([A, B, C, C]);
  assert.deepEqual(handle.tracker.facts({}).watched_channels, [A, B, C], "max counts the list without duplicates");
});

test("messages in a watched channel are delivered after the list is set", async (t) => {
  const { ports, delivered, WS } = await start(t, watchRequirements());
  for (let i = 0; i < 10 && WS.instances.length === 0; i++) await flush();
  const ws = WS.last;
  ws.serverSend({ op: 10, d: { heartbeat_interval: 40_000 } });
  ws.serverSend({ op: 0, s: 1, t: "READY", d: { session_id: "s", resume_gateway_url: "wss://resume.example.test", user: { id: BOT_USER_ID }, application: { id: APP_ID } } });
  const message = (id, s) => ws.serverSend({ op: 0, s, t: "MESSAGE_CREATE", d: { id, channel_id: A, guild_id: "100000000000000030", type: 0, content: "x", author: { id: "100000000000000040" }, mentions: [], mention_roles: [] } });
  message("100000000000000301", 2);
  await flush(20);
  assert.equal(delivered.length, 0, "not watched yet");
  await ports.gateway.setWatchedChannels([A]);
  message("100000000000000302", 3);
  for (let i = 0; i < 20 && delivered.length === 0; i++) await flush();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].reason, "watched");
  assert.equal(delivered[0].data.id, "100000000000000302");
});
