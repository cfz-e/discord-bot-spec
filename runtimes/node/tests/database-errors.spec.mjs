// Gateway events and tracked state while the runtime database refuses writes (SQLITE_BUSY, SQLITE_FULL).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createForwarder, createLogger, createTracker, openDatabase } from "../src/index.mjs";
import { APP_ID, BOT_USER_ID, EXAMPLE_RULES, collectLogs, createFakeTimers } from "./helpers.mjs";

const TRACKING = { threads: { days: 30 }, dmChannels: { days: 30 } };
const GUILD = "100000000000000030";
const THREAD = "100000000000000020";
const TABLES = ["tracked_threads", "tracked_dm_channels", "managed_roles", "watched_channels", "runtime_state"];

function setup(t, { maxHeldEvents } = {}) {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const clock = createFakeTimers();
  const logs = collectLogs();
  const log = createLogger({ write: logs.write, level: "debug", now: clock.now });
  const newTracker = () => createTracker({ db, tracking: TRACKING, watch: { channels: { max: 10 } }, log, now: clock.now, timers: clock.timers });
  const tracker = newTracker();
  tracker.setUser(BOT_USER_ID);
  const added = [];
  const outbox = {
    failing: false,
    add(id, body) {
      if (outbox.failing) throw new Error("database is locked");
      added.push(JSON.parse(body));
      return true;
    },
  };
  const fwd = createForwarder({ gateway: { rules: EXAMPLE_RULES }, tracker, outbox, appId: APP_ID, log, now: clock.now, timers: clock.timers, maxHeldEvents });
  const send = (type, d) => fwd.onDispatch({ t: type, s: 1, d, raw: JSON.stringify({ op: 0, t: type, s: 1, d }) });
  const dm = (id) => send("MESSAGE_CREATE", { id, channel_id: "100000000000000060", type: 0, content: "private words", author: { id: "100000000000000040" }, mentions: [] });
  const refuse = () => {
    for (const table of TABLES) for (const op of ["INSERT", "UPDATE", "DELETE"]) db.exec(`CREATE TRIGGER fail_${table}_${op} BEFORE ${op} ON ${table} BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END;`);
  };
  const allow = () => {
    for (const table of TABLES) for (const op of ["INSERT", "UPDATE", "DELETE"]) db.exec(`DROP TRIGGER fail_${table}_${op}`);
  };
  return { db, clock, logs, tracker, newTracker, outbox, added, fwd, send, dm, refuse, allow };
}

test("an event the outbox could not store is kept and stored later, in order", async (t) => {
  const { clock, outbox, added, fwd, dm, logs } = setup(t);
  outbox.failing = true;
  dm("100000000000000301");
  await clock.advance(5_000);
  dm("100000000000000302");
  outbox.failing = false;
  // Not stored ahead of the ones that wait.
  dm("100000000000000303");
  assert.equal(added.length, 0);
  await clock.advance(60_000);
  assert.deepEqual(added.map((e) => e.data.id), ["100000000000000301", "100000000000000302", "100000000000000303"]);
  assert.equal(fwd.stats.queued, 3);
  dm("100000000000000304");
  assert.equal(added.length, 4, "stored at once again");
  assert.equal(logs.text().includes("private words"), false);
});

test("the events kept in memory are bounded: the oldest is dropped with a warning", async (t) => {
  const { clock, outbox, added, dm, logs } = setup(t, { maxHeldEvents: 2 });
  outbox.failing = true;
  for (const n of [1, 2, 3]) dm(`10000000000000030${n}`);
  outbox.failing = false;
  await clock.advance(60_000);
  assert.deepEqual(added.map((e) => e.data.id), ["100000000000000302", "100000000000000303"]);
  assert.match(logs.text(), /oldest event dropped/);
});

test("stopping the forwarder stores the kept events at once, or reports how many are lost", async (t) => {
  const { clock, outbox, added, fwd, dm, logs } = setup(t);
  outbox.failing = true;
  dm("100000000000000301");
  outbox.failing = false;
  fwd.stop();
  assert.equal(added.length, 1);
  outbox.failing = true;
  dm("100000000000000302");
  fwd.stop();
  assert.equal(logs.parsed().at(-1).fields.count, 1);
  outbox.failing = false;
  await clock.advance(120_000);
  assert.equal(added.length, 1, "nothing is written after the stop");
});

test("a failing write of the tracked state loses neither the event nor the state", async (t) => {
  const { clock, tracker, newTracker, added, send, dm, refuse, allow } = setup(t);
  refuse();
  dm("100000000000000301");
  assert.equal(added.length, 1, "the event is stored although its channel could not be");
  assert.deepEqual(tracker.facts({}).dm_channels, ["100000000000000060"]);
  send("THREAD_CREATE", { id: THREAD, owner_id: BOT_USER_ID, parent_id: "100000000000000010", thread_metadata: { archived: false } });
  send("GUILD_CREATE", { id: GUILD, roles: [{ id: "100000000000000070", tags: { bot_id: BOT_USER_ID } }] });
  send("MESSAGE_CREATE", { id: "100000000000000302", channel_id: THREAD, guild_id: GUILD, type: 0, content: "x", author: { id: "100000000000000040" }, mentions: [] });
  assert.equal(added.at(-1).reason, "thread", "the rules see the state although it is not stored yet");
  assert.doesNotThrow(() => tracker.prune());
  allow();
  await clock.advance(60_000);
  const facts = newTracker().facts({ guild_id: GUILD });
  assert.deepEqual(facts.dm_channels, ["100000000000000060"]);
  assert.deepEqual(Object.keys(facts.threads), [THREAD]);
  assert.deepEqual(facts.role_ids, ["100000000000000070"]);
});

test("another bot user clears the state even while the database fails; the port rejects until the write is stored", async (t) => {
  const { clock, tracker, newTracker, dm, refuse, allow } = setup(t);
  dm("100000000000000301");
  tracker.setWatched(["100000000000000080"]);
  refuse();
  tracker.setUser("100000000000000999");
  assert.deepEqual(tracker.facts({}).dm_channels, []);
  assert.deepEqual(tracker.facts({}).watched_channels, []);
  assert.throws(() => tracker.setWatched(["100000000000000081"]));
  assert.deepEqual(tracker.facts({}).watched_channels, []);
  allow();
  tracker.setWatched(["100000000000000082"]);
  await clock.advance(60_000);
  const again = newTracker();
  assert.equal(again.userId, "100000000000000999");
  assert.deepEqual(again.facts({}).dm_channels, []);
  assert.deepEqual(again.facts({}).watched_channels, ["100000000000000082"], "the later retry does not undo the bot's list");
});
