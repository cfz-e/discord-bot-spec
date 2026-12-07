import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { createLogger, createOutbox, createSigner, openDatabase } from "../src/index.mjs";
import { classifyStatus, parseRetryAfter } from "../src/gateway/outbox.mjs";
import { collectLogs, createFakeTimers, flush, tempDir } from "./helpers.mjs";

const signer = createSigner(generateKeyPairSync("ed25519").privateKey);

function setup(t, respond, { file, maxEvents } = {}) {
  const db = openDatabase(file ?? join(tempDir(t, "outbox"), "runtime.sqlite"), { synchronous: "FULL" });
  t.after(() => db.close());
  const clock = createFakeTimers();
  const logs = collectLogs();
  const attempts = [];
  const outbox = createOutbox({
    db,
    signer,
    log: createLogger({ write: logs.write, level: "debug", now: clock.now }),
    now: clock.now,
    timers: clock.timers,
    maxEvents,
    deliver: async (req) => {
      attempts.push({ ...req, at: clock.now() });
      return respond(attempts.length, req);
    },
  });
  return { db, outbox, clock, attempts, logs };
}

test("status classes of gateway protocol v1 §5", () => {
  for (const s of [200, 202, 204, 299]) assert.equal(classifyStatus(s), "done");
  for (const s of [408, 429, 500, 502, 503, 599]) assert.equal(classifyStatus(s), "retry");
  for (const s of [400, 401, 403, 404, 409, 410, 301]) assert.equal(classifyStatus(s), "drop");
  assert.equal(parseRetryAfter("12", 0), 12);
  assert.equal(parseRetryAfter(new Date(60_000).toUTCString(), 0), 60);
  assert.equal(parseRetryAfter("soon", 0), null);
});

test("transient failures retry at 10 s, 30 s, 2 min, 10 min, 30 min: 6 deliveries, then dropped", async (t) => {
  const { outbox, clock, attempts, logs } = setup(t, () => new Response("busy", { status: 503 }));
  outbox.add("e1", '{"v":1}');
  await outbox.runDue();
  const start = attempts[0].at;
  for (const waitS of [10, 30, 120, 600, 1800]) {
    clock.set(clock.now() + waitS * 1000 - 1);
    await outbox.runDue();
    const before = attempts.length;
    clock.set(clock.now() + 1);
    await outbox.runDue();
    assert.equal(attempts.length, before + 1, `retry after ${waitS}s`);
  }
  assert.equal(attempts.length, 6);
  assert.equal(attempts.at(-1).at - start, (10 + 30 + 120 + 600 + 1800) * 1000);
  assert.equal(outbox.list().length, 0);
  assert.match(logs.text(), /not delivered after 6 attempts/);
  // Each attempt is signed anew with the time of signing.
  assert.notEqual(attempts[0].headers["x-gateway-timestamp"], attempts[5].headers["x-gateway-timestamp"]);
});

test("errors and timeouts are transient too", async (t) => {
  const { outbox, clock, attempts } = setup(t, (n) => (n === 1 ? Promise.reject(new Error("network")) : n === 2 ? new Promise(() => {}) : new Response(null, { status: 200 })));
  outbox.add("e1", "{}");
  await outbox.runDue();
  assert.equal(outbox.list()[0].attempts, 1);
  clock.set(clock.now() + 10_000);
  const p = outbox.runDue();
  await flush();
  await clock.advance(10_000); // the 10 s delivery timeout
  await p;
  assert.equal(outbox.list()[0].attempts, 2);
  assert.equal(attempts[1].signal.aborted, true);
  clock.set(clock.now() + 30_000);
  await outbox.runDue();
  assert.equal(outbox.list().length, 0);
});

test("429 honours Retry-After; other 4xx are not retried", async (t) => {
  const { outbox, clock, attempts } = setup(t, (n, req) => (req.headers["x-gateway-event-id"] === "bad" ? new Response(null, { status: 401 }) : n === 1 ? new Response(null, { status: 429, headers: { "retry-after": "90" } }) : new Response(null, { status: 200 })));
  outbox.add("e1", "{}");
  await outbox.runDue();
  assert.equal(outbox.list()[0].next_at, clock.now() + 90_000);
  outbox.add("bad", "{}");
  await outbox.runDue();
  assert.deepEqual(outbox.list().map((r) => r.event_id), ["e1"]);
  clock.set(clock.now() + 90_000);
  await outbox.runDue();
  assert.equal(outbox.list().length, 0);
  assert.equal(attempts.length, 3);
});

test("undelivered events survive a restart; duplicates are ignored; the outbox is bounded", async (t) => {
  const file = join(tempDir(t, "outbox-restart"), "runtime.sqlite");
  {
    const db = openDatabase(file, { synchronous: "FULL" });
    // Same clock as the restarted outbox below (createFakeTimers' start), not the real time.
    const o = createOutbox({ db, signer, now: createFakeTimers().now, log: createLogger({ write: () => {} }), deliver: async () => new Response(null, { status: 200 }) });
    assert.equal(o.add("e1", '{"a":1}'), true);
    assert.equal(o.add("e1", '{"a":1}'), false);
    o.add("e2", '{"a":2}');
    db.close(); // stopped before delivering
  }
  const { outbox, attempts } = setup(t, () => new Response(null, { status: 200 }), { file });
  await outbox.runDue();
  assert.deepEqual(attempts.map((a) => a.body).sort(), ['{"a":1}', '{"a":2}']);

  const small = setup(t, () => new Response(null, { status: 200 }), { maxEvents: 2 });
  small.outbox.add("a", "{}");
  small.outbox.add("b", "{}");
  small.outbox.add("c", "{}");
  assert.deepEqual(small.outbox.list().map((r) => r.event_id), ["b", "c"]);
  assert.match(small.logs.text(), /oldest event dropped/);
});

test("an outbox error backs off on a timer instead of spinning, then recovers", async (t) => {
  const { db, outbox, clock, attempts, logs } = setup(t, () => new Response(null, { status: 200 }));
  // The delivery succeeds but removing the row fails: the row stays due.
  db.exec("CREATE TRIGGER outbox_fail BEFORE DELETE ON outbox BEGIN SELECT RAISE(FAIL, 'disk on fire'); END;");
  outbox.add("e1", "{}");
  outbox.start();
  t.after(() => outbox.stop(0));
  await flush(20);
  assert.equal(attempts.length, 1, "no immediate redelivery after an outbox error");
  assert.match(logs.text(), /gateway outbox error, retrying later/);
  assert.match(logs.text(), /disk on fire/);
  await clock.advance(999);
  assert.equal(attempts.length, 1);
  await clock.advance(1);
  assert.equal(attempts.length, 2, "retried after 1 s");
  await clock.advance(1999);
  assert.equal(attempts.length, 2);
  await clock.advance(1);
  assert.equal(attempts.length, 3, "then after 2 s");
  assert.equal(outbox.stats.errors, 3);
  db.exec("DROP TRIGGER outbox_fail");
  await clock.advance(4000);
  assert.equal(attempts.length, 4);
  assert.equal(outbox.list().length, 0);
  assert.equal(outbox.stats.delivered, 1);
});

test("at most once: an event id the outbox finished with is ignored for 24 hours, and the list is bounded", async (t) => {
  const { db, outbox, clock, attempts } = setup(t, (n, req) => new Response(null, { status: req.headers["x-gateway-event-id"] === "rej" ? 400 : 200 }));
  assert.equal(outbox.add("e1", "{}"), true);
  assert.equal(outbox.add("rej", "{}"), true);
  await outbox.runDue();
  assert.equal(attempts.length, 2);
  assert.equal(outbox.list().length, 0);
  // Delivered (or rejected by the bot) and gone from the outbox: a re-add is still ignored.
  assert.equal(outbox.add("e1", "{}"), false);
  assert.equal(outbox.add("rej", "{}"), false);
  await outbox.runDue();
  assert.equal(attempts.length, 2);
  assert.equal(outbox.stats.duplicates, 2);
  // After 24 hours the id is forgotten.
  clock.set(clock.now() + 24 * 3600_000);
  assert.equal(outbox.add("e1", "{}"), true);
  await outbox.runDue();
  assert.equal(attempts.length, 3);

  const small = setup(t, () => new Response(null, { status: 200 }));
  const bounded = createOutbox({ db: small.db, signer, log: createLogger({ write: () => {} }), now: small.clock.now, timers: small.clock.timers, maxDeliveredIds: 3, deliver: async () => new Response(null, { status: 200 }) });
  for (let i = 0; i < 5; i++) bounded.add(`b${i}`, "{}");
  await bounded.runDue(); // 4 at a time
  await bounded.runDue();
  bounded.start(); // prunes
  await bounded.stop(0);
  assert.deepEqual(small.db.prepare("SELECT event_id FROM outbox_delivered ORDER BY event_id").all().map((r) => r.event_id), ["b2", "b3", "b4"]);
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM outbox_delivered").get().n >= 1);
});

test("deliveries that timed out but never settled count against maxUnsettled", async (t) => {
  const db = openDatabase(join(tempDir(t, "outbox-cap"), "runtime.sqlite"));
  t.after(() => db.close());
  const clock = createFakeTimers();
  const logs = collectLogs();
  const calls = [];
  const outbox = createOutbox({
    db,
    signer,
    log: createLogger({ write: logs.write, now: clock.now }),
    now: clock.now,
    timers: clock.timers,
    concurrency: 2,
    maxUnsettled: 3,
    deliver: () =>
      new Promise((resolve) => {
        calls.push(resolve);
      }),
  });
  for (let i = 0; i < 6; i++) outbox.add(`h${i}`, "{}");
  outbox.start();
  t.after(() => outbox.stop(0));
  await flush();
  assert.equal(calls.length, 2);
  await clock.advance(10_000); // both time out; their handlers keep running
  assert.equal(calls.length, 3, "only one more: 3 unsettled at most");
  assert.equal(outbox.unsettled, 3);
  await clock.advance(10_000);
  assert.equal(calls.length, 3);
  assert.match(logs.text(), /too many bot deliveries have not finished/);
  // A handler finishing frees a slot.
  calls[0](new Response(null, { status: 200 }));
  await flush();
  assert.equal(calls.length, 4);
});
