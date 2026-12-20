import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { createForwarder, createLogger, createOutbox, createSigner, createTracker, openDatabase } from "../src/index.mjs";
import { DEFAULT_TRACKING_BOUND } from "../src/gateway/tracking.mjs";
import { FILTER_COST } from "../../../tools/gateway-filter.mjs";
import { generateKeyPairSync } from "node:crypto";
import { APP_ID, BOT_USER_ID, collectLogs, createFakeTimers, readVector, tempDir } from "./helpers.mjs";

const filterVectors = readVector("gateway-filter");
const TRACKING = { threads: { days: 30 }, dmChannels: { days: 30 } };
const WATCH = { channels: { max: 1000 } };

function memDb(t) {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  return db;
}

/** Builds the vectors' bot state through the events §5 tracks. */
function seed(tracker, bot) {
  tracker.setUser(bot.user_id);
  tracker.apply("GUILD_CREATE", {
    id: "100000000000000030",
    roles: [
      { id: "100000000000000069", name: "everyone" },
      ...bot.role_ids.map((id) => ({ id, name: "managed", tags: { bot_id: bot.user_id } })),
      { id: "100000000000000071", name: "other bot", tags: { bot_id: "100000000000000999" } },
    ],
    threads: [
      ...Object.entries(bot.threads).map(([id, th]) => ({ id, owner_id: bot.user_id, parent_id: th.parent_id, thread_metadata: { archived: th.archived } })),
      { id: "100000000000000022", owner_id: "100000000000000040", parent_id: "100000000000000010", thread_metadata: { archived: false } },
    ],
  });
  for (const ch of bot.dm_channels) tracker.apply("MESSAGE_CREATE", { id: "100000000000000900", channel_id: ch, author: { id: "100000000000000040" } });
  // Watched channels are set by the bot, not derived from events (§5).
  tracker.setWatched(bot.watched_channels);
}

test("tracked state built from events equals the vectors' bot variable", (t) => {
  const tracker = createTracker({ db: memDb(t), tracking: TRACKING, watch: WATCH });
  seed(tracker, filterVectors.bot);
  const facts = tracker.facts({ guild_id: "100000000000000030" });
  assert.equal(facts.user_id, filterVectors.bot.user_id);
  assert.deepEqual(facts.role_ids, filterVectors.bot.role_ids);
  assert.deepEqual(facts.threads, filterVectors.bot.threads);
  assert.deepEqual(facts.dm_channels, filterVectors.bot.dm_channels);
  assert.deepEqual(facts.watched_channels, filterVectors.bot.watched_channels);
  assert.deepEqual(tracker.facts({}).role_ids, []);
});

test("every gateway filter vector gets its expected decision through the forwarder", (t) => {
  for (const set of filterVectors.rule_sets) {
    for (const c of set.cases) {
      const db = memDb(t);
      const tracker = createTracker({ db, tracking: TRACKING, watch: WATCH });
      seed(tracker, set.bot ?? filterVectors.bot);
      const added = [];
      const outbox = { add: (id, body) => (added.push({ id, body }), true) };
      const fwd = createForwarder({ gateway: { rules: set.rules }, tracker, outbox, appId: APP_ID, log: createLogger({ write: () => {} }) });
      // A session, for the session-based event ids of gateway protocol v1 §3.
      fwd.onDispatch({ t: "READY", s: 1, d: { session_id: "test-session", user: { id: filterVectors.bot.user_id }, application: { id: APP_ID } }, raw: null });
      fwd.onDispatch({ t: c.t, s: 9, d: c.d, raw: JSON.stringify({ op: 0, s: 9, t: c.t, d: c.d }) });
      const reason = added.length ? JSON.parse(added[0].body).reason : null;
      assert.equal(reason, c.expected, `${set.name}/${c.name}: ${c.why}`);
    }
  }
});

test("state updates come after the rules (§2 step 4) and follow §5", (t) => {
  const tracker = createTracker({ db: memDb(t), tracking: TRACKING });
  tracker.setUser(BOT_USER_ID);
  const added = [];
  const fwd = createForwarder({ gateway: { rules: filterVectors.rule_sets[0].rules }, tracker, outbox: { add: (id, body) => (added.push(JSON.parse(body)), true) }, appId: APP_ID, log: createLogger({ write: () => {} }) });
  const send = (t, d) => fwd.onDispatch({ t, s: 1, d, raw: JSON.stringify({ op: 0, t, s: 1, d }) });
  const msg = (id, channel) => ({ id, channel_id: channel, guild_id: "100000000000000030", type: 0, content: "x", author: { id: "100000000000000040" }, mentions: [] });
  send("MESSAGE_CREATE", msg("100000000000000500", "100000000000000020"));
  assert.equal(added.length, 0); // not an owned thread yet
  send("THREAD_CREATE", { id: "100000000000000020", owner_id: BOT_USER_ID, parent_id: "100000000000000010", thread_metadata: { archived: false } });
  send("MESSAGE_CREATE", msg("100000000000000501", "100000000000000020"));
  assert.equal(added.at(-1).reason, "thread");
  send("THREAD_UPDATE", { id: "100000000000000020", owner_id: BOT_USER_ID, parent_id: "100000000000000010", thread_metadata: { archived: true } });
  send("MESSAGE_CREATE", msg("100000000000000502", "100000000000000020"));
  assert.equal(added.length, 1); // archived: MESSAGE_CREATE not delivered by the rule
  send("THREAD_DELETE", { id: "100000000000000020", guild_id: "100000000000000030", parent_id: "100000000000000010", type: 11 });
  assert.equal(added.at(-1).type, "THREAD_DELETE"); // evaluated while still tracked
  assert.deepEqual(tracker.facts({}).threads, {}); // removed afterwards
  // Threads owned by someone else are never tracked.
  send("THREAD_CREATE", { id: "100000000000000023", owner_id: "100000000000000040", parent_id: "100000000000000010" });
  assert.deepEqual(tracker.facts({}).threads, {});
  // The bot's own DM message is not delivered but its channel is tracked.
  send("MESSAGE_CREATE", { id: "100000000000000600", channel_id: "100000000000000061", author: { id: BOT_USER_ID }, content: "hi" });
  assert.deepEqual(tracker.facts({}).dm_channels, ["100000000000000061"]);
  // Managed roles from role events.
  send("GUILD_ROLE_CREATE", { guild_id: "100000000000000030", role: { id: "100000000000000070", tags: { bot_id: BOT_USER_ID } } });
  assert.deepEqual(tracker.facts({ guild_id: "100000000000000030" }).role_ids, ["100000000000000070"]);
  send("GUILD_ROLE_DELETE", { guild_id: "100000000000000030", role_id: "100000000000000070" });
  assert.deepEqual(tracker.facts({ guild_id: "100000000000000030" }).role_ids, []);
});

test("tracking: retention, the eviction bound, persistence and a different bot user", (t) => {
  const file = join(tempDir(t, "track"), "runtime.sqlite");
  const clock = createFakeTimers();
  let db = openDatabase(file);
  let tracker = createTracker({ db, tracking: { threads: { days: 1 }, dmChannels: { days: 2 } }, now: clock.now, maxEntries: 1000 });
  tracker.setUser(BOT_USER_ID);
  for (let i = 0; i < 1005; i++) tracker.apply("MESSAGE_CREATE", { channel_id: String(200000000000000000n + BigInt(i)), author: { id: "1" } });
  assert.equal(tracker.sizes().dmChannels, 1000); // the 5 seen longest ago were evicted
  assert.equal(tracker.facts({}).dm_channels.includes("200000000000000000"), false);
  tracker.apply("THREAD_CREATE", { id: "300000000000000000", owner_id: BOT_USER_ID, parent_id: "1" });
  clock.set(clock.now() + 24 * 3600_000);
  assert.equal(tracker.prune(), 0); // kept for at least the declared days
  clock.set(clock.now() + 1);
  assert.equal(tracker.prune(), 1); // the thread (1 day); DMs are kept 2 days
  tracker.flush();
  db.close();
  db = openDatabase(file);
  tracker = createTracker({ db, tracking: { threads: { days: 1 }, dmChannels: { days: 2 } }, now: clock.now, maxEntries: 1000 });
  assert.equal(tracker.sizes().dmChannels, 1000);
  tracker.setUser("100000000000000999");
  assert.equal(tracker.sizes().dmChannels, 0);
  db.close();
  assert.throws(() => createTracker({ db: openDatabase(":memory:"), maxEntries: 999 }), /at least 1000/);
});

test("tracking: the default bound is the 5000 entries the filter cost model assumes (§3.3)", (t) => {
  assert.equal(DEFAULT_TRACKING_BOUND, 5000);
  assert.equal(DEFAULT_TRACKING_BOUND, FILTER_COST.trackedEntries);
  const db = memDb(t);
  const clock = createFakeTimers();
  const tracker = createTracker({ db, tracking: TRACKING, now: clock.now });
  tracker.setUser(BOT_USER_ID);
  for (let i = 0; i < 5003; i++) {
    clock.set(clock.now() + 1);
    tracker.apply("MESSAGE_CREATE", { channel_id: String(200000000000000000n + BigInt(i)), author: { id: "1" } });
  }
  assert.equal(tracker.sizes().dmChannels, 5000);
  tracker.flush();
  // State saved under a larger bound is cut to the current one when loaded, newest kept.
  const smaller = createTracker({ db, tracking: TRACKING, now: clock.now, maxEntries: 1000 });
  assert.equal(smaller.sizes().dmChannels, 1000);
  assert.equal(smaller.facts({}).dm_channels.includes("200000000000005002"), true);
  assert.equal(smaller.facts({}).dm_channels.includes("200000000000004002"), false);
  assert.equal(db.prepare("SELECT count(*) AS n FROM tracked_dm_channels").get().n, 1000);
});

test("events are signed per gateway protocol v1 and delivered through the outbox", async (t) => {
  const db = memDb(t);
  const clock = createFakeTimers();
  const { privateKey } = generateKeyPairSync("ed25519");
  const signer = createSigner(privateKey);
  const received = [];
  const outbox = createOutbox({
    db,
    signer,
    log: createLogger({ write: () => {} }),
    now: clock.now,
    timers: clock.timers,
    deliver: async ({ body, headers }) => {
      received.push({ body, headers });
      return new Response(null, { status: 204 });
    },
  });
  const tracker = createTracker({ db, tracking: TRACKING });
  tracker.setUser(BOT_USER_ID);
  const fwd = createForwarder({ gateway: { rules: filterVectors.rule_sets[0].rules }, tracker, outbox, appId: APP_ID, log: createLogger({ write: () => {} }), now: clock.now });
  // A frame whose d has numbers JSON.stringify would rewrite: data is forwarded as received.
  const raw = `{"op":0,"s":42,"t":"MESSAGE_CREATE","d":{"id":"100000000000000101","channel_id":"100000000000000060","type":0,"nonce":123456789012345678901,"flags":0.0,"content":"hi","author":{"id":"100000000000000040"}}}`;
  fwd.onDispatch({ t: "MESSAGE_CREATE", s: 42, d: JSON.parse(raw).d, raw });
  await outbox.runDue();
  assert.equal(received.length, 1);
  const { body, headers } = received[0];
  const env = JSON.parse(body);
  assert.equal(env.v, 1);
  assert.equal(env.id, `${APP_ID}:MESSAGE_CREATE:100000000000000101`);
  assert.equal(env.app_id, APP_ID);
  assert.equal(env.reason, "dm");
  assert.equal(env.seq, 42);
  assert.equal(env.received_at, new Date(clock.now()).toISOString());
  assert.ok(body.endsWith(`"data":${raw.slice(raw.indexOf('"d":') + 4, -1)}}`));
  assert.equal(headers["x-gateway-event-id"], env.id);
  assert.equal(headers["content-type"], "application/json");
  assert.equal(headers["x-gateway-timestamp"], String(Math.floor(clock.now() / 1000)));
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(signer.publicKeyHex, "hex")]);
  const ok = verify(null, Buffer.from(headers["x-gateway-timestamp"] + body), createPublicKey({ key: spki, format: "der", type: "spki" }), Buffer.from(headers["x-gateway-signature-ed25519"], "hex"));
  assert.equal(ok, true);
  assert.equal(outbox.list().length, 0);
});

test("a READY for another application is fatal", (t) => {
  const fatals = [];
  const logs = collectLogs();
  const fwd = createForwarder({ gateway: { rules: filterVectors.rule_sets[0].rules }, tracker: createTracker({ db: memDb(t) }), outbox: { add: () => true }, appId: APP_ID, log: createLogger({ write: logs.write }), onFatal: (e) => fatals.push(e) });
  fwd.onDispatch({ t: "READY", s: 1, d: { user: { id: BOT_USER_ID }, application: { id: "100000000000000002" } }, raw: "{}" });
  assert.equal(fatals.length, 1);
});
