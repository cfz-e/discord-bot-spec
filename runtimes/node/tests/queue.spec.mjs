import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { createLogger, createQueue, openDatabase } from "../src/index.mjs";
import { collectLogs, createFakeTimers, flush, tempDir } from "./helpers.mjs";

const REQ = { delivery: "at-least-once", maxDelaySeconds: 3600, maxPayloadBytes: 64, minJobMinutes: 1, minAttempts: 3 };

function setup(t, { handleJob = async () => {}, req = REQ, file, options } = {}) {
  const path = file ?? join(tempDir(t, "queue"), "runtime.sqlite");
  const db = openDatabase(path, { synchronous: "FULL" });
  t.after(() => db.close());
  const clock = createFakeTimers();
  const logs = collectLogs();
  const log = createLogger({ write: logs.write, level: "debug", now: clock.now });
  const calls = [];
  const queue = createQueue({
    db,
    queue: req,
    handleJob: (job) => {
      calls.push({ job, at: clock.now() });
      return handleJob(job, calls.length);
    },
    log,
    now: clock.now,
    timers: clock.timers,
    random: () => 1,
    options,
  });
  return { db, path, queue, clock, calls, logs };
}

const job = (id = "j1", payload = { n: 1 }) => ({ id, type: "work", payload });

test("enqueue validates the job, the payload size and the delay (never clamps)", async (t) => {
  const { queue } = setup(t);
  await queue.enqueue(job());
  await queue.enqueue(job("j2"), { delaySeconds: 3600 });
  await queue.enqueue(job("j3"), { delaySeconds: 0 });
  await assert.rejects(queue.enqueue(job("j4"), { delaySeconds: 3601 }), RangeError);
  await assert.rejects(queue.enqueue(job("j5"), { delaySeconds: 1.5 }), RangeError);
  await assert.rejects(queue.enqueue(job("j6"), { delaySeconds: -1 }), RangeError);
  await assert.rejects(queue.enqueue(job("j7", "x".repeat(100))), /maxPayloadBytes/);
  await assert.rejects(queue.enqueue({ id: "", type: "t", payload: 1 }), /job\.id/);
  await assert.rejects(queue.enqueue({ id: "a", type: "t".repeat(65), payload: 1 }), /job\.type/);
  await assert.rejects(queue.enqueue({ id: "a", type: "t", payload: undefined }), /JSON-serializable/);
  await assert.rejects(queue.enqueue({ id: "a", type: "t", payload: 1n }), TypeError);
  assert.equal(queue.list().length, 3);
});

test("same id twice is two jobs (js-module v1 §4.2)", async (t) => {
  const { queue, calls } = setup(t);
  await queue.enqueue(job("same"));
  await queue.enqueue(job("same"));
  await queue.runDue();
  assert.equal(calls.length, 2);
  assert.equal(queue.list().length, 0);
});

test("a delay is the earliest delivery time, with 1-second granularity", async (t) => {
  const { queue, clock, calls } = setup(t);
  await queue.enqueue(job(), { delaySeconds: 5 });
  await queue.runDue();
  assert.equal(calls.length, 0);
  clock.set(clock.now() + 4_999);
  await queue.runDue();
  assert.equal(calls.length, 0);
  clock.set(clock.now() + 1);
  await queue.runDue();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].job, { id: "j1", type: "work", payload: { n: 1 } });
});

test("failed deliveries are retried with backoff and discarded after minAttempts, without the payload in the log", async (t) => {
  const { queue, clock, calls, logs } = setup(t, { handleJob: async () => Promise.reject(new Error("boom")) });
  await queue.enqueue(job("j1", { secret: "payload-content" }));
  await queue.runDue();
  assert.equal(calls.length, 1);
  const [row] = queue.list();
  assert.equal(row.failures, 1);
  assert.equal(row.run_at, clock.now() + 5_000); // backoff base 5 s, random() = 1
  clock.set(clock.now() + 5_000);
  await queue.runDue();
  assert.equal(queue.list()[0].failures, 2);
  assert.equal(queue.list()[0].run_at, clock.now() + 10_000);
  clock.set(clock.now() + 10_000);
  await queue.runDue();
  assert.equal(calls.length, 3);
  assert.equal(queue.list().length, 0);
  assert.match(logs.text(), /job discarded after failed deliveries/);
  assert.equal(logs.text().includes("payload-content"), false);
});

test("retryAfterSeconds redelivers the same job later and does not count as an attempt", async (t) => {
  let n = 0;
  const { queue, clock, calls } = setup(t, {
    handleJob: async () => {
      n++;
      if (n <= 4) throw Object.assign(new Error("busy"), { retryAfterSeconds: n === 4 ? 999_999 : 2 });
    },
  });
  await queue.enqueue(job());
  for (let i = 0; i < 3; i++) {
    await queue.runDue();
    assert.equal(queue.list()[0].failures, 0);
    assert.equal(queue.list()[0].run_at, clock.now() + 2_000);
    clock.set(clock.now() + 2_000);
  }
  // A request above maxDelaySeconds waits maxDelaySeconds (min(retryAfterSeconds, maxDelaySeconds)).
  await queue.runDue();
  assert.equal(queue.list()[0].run_at, clock.now() + 3600 * 1000);
  clock.set(clock.now() + 3600 * 1000);
  await queue.runDue();
  assert.equal(calls.length, 5);
  assert.ok(calls.every((c) => c.job.id === "j1"));
  assert.equal(queue.list().length, 0);
});

test("invalid retryAfterSeconds values are ordinary failures", async (t) => {
  const { queue } = setup(t, { handleJob: async () => Promise.reject({ retryAfterSeconds: Number.NaN }) });
  await queue.enqueue(job());
  await queue.runDue();
  assert.equal(queue.list()[0].failures, 1);
});

test("a delivery that runs past minJobMinutes + grace counts as failed", async (t) => {
  const { queue, clock } = setup(t, { handleJob: () => new Promise(() => {}) });
  await queue.enqueue(job());
  const p = queue.runDue();
  await flush();
  assert.equal(queue.list()[0].lease !== null, true);
  await clock.advance(queue.jobTimeoutMs);
  await p;
  assert.equal(queue.list()[0].failures, 1);
  assert.equal(queue.list()[0].lease, null);
});

test("jobs survive a restart; a job running at the crash counts as a failed delivery", async (t) => {
  const dir = tempDir(t, "queue-restart");
  const file = join(dir, "runtime.sqlite");
  {
    const db = openDatabase(file, { synchronous: "FULL" });
    const clock = createFakeTimers();
    const q = createQueue({ db, queue: REQ, handleJob: () => new Promise(() => {}), log: createLogger({ write: () => {} }), now: clock.now, timers: clock.timers });
    await q.enqueue(job("running"));
    await q.enqueue(job("waiting"), { delaySeconds: 60 });
    q.runDue(); // leaves "running" leased, as if the process died during the delivery
    await flush();
    db.close();
  }
  const { queue, clock, calls } = setup(t, { file });
  queue.start();
  await flush();
  const rows = queue.list();
  assert.equal(rows.length, 2);
  const running = rows.find((r) => r.job_id === "running");
  assert.equal(running.failures, 1);
  assert.equal(running.lease, null);
  await queue.stop();
  clock.set(clock.now() + 120_000);
  await queue.runDue();
  assert.deepEqual(calls.map((c) => c.job.id).sort(), ["running", "waiting"]);
});

test("the runner delivers on its own once started", async (t) => {
  const { queue, clock, calls } = setup(t);
  queue.start();
  await queue.enqueue(job("a"));
  await flush();
  assert.equal(calls.length, 1);
  await queue.enqueue(job("b"), { delaySeconds: 30 });
  await clock.advance(29_000);
  assert.equal(calls.length, 1);
  await clock.advance(1_000);
  assert.equal(calls.length, 2);
  await queue.stop();
});

test("a job that asks for redelivery after 0 seconds does not keep the event loop from running", async (t) => {
  let turns = 0;
  let running = true;
  const turn = () => {
    turns++;
    if (running) setImmediate(turn);
  };
  // Without I/O in the handler; it gives up after 200 deliveries so that a broken runner ends too.
  const { queue, calls } = setup(t, { handleJob: async (_job, n) => (n < 200 ? Promise.reject({ retryAfterSeconds: 0 }) : undefined) });
  setImmediate(turn);
  queue.start();
  await queue.enqueue(job());
  while (queue.list().length > 0) await flush(1);
  running = false;
  await queue.stop();
  assert.equal(calls.length, 200);
  assert.ok(turns >= 199, `the event loop turned ${turns} times during 200 deliveries`);
});

test("pause stops claiming; running deliveries go on and new jobs are still stored", async (t) => {
  const release = [];
  const { queue, clock, calls } = setup(t, { options: { concurrency: 1 }, handleJob: () => new Promise((r) => release.push(r)) });
  queue.start();
  await queue.enqueue(job("a"));
  await queue.enqueue(job("b"));
  await flush();
  queue.pause();
  release[0]();
  await queue.enqueue(job("c"));
  await clock.advance(120_000);
  assert.deepEqual(calls.map((c) => c.job.id), ["a"]);
  assert.deepEqual(queue.list().map((r) => r.job_id), ["b", "c"]);
  await queue.stop();
});

test("one pump fills every free slot, and no more than the concurrency limit", async (t) => {
  const { queue, calls } = setup(t, { options: { concurrency: 4 } });
  for (let i = 1; i <= 5; i++) await queue.enqueue(job(`j${i}`));
  await queue.runDue();
  assert.deepEqual(calls.map((c) => c.job.id), ["j1", "j2", "j3", "j4"]);
  assert.equal(queue.list().length, 1);
  await queue.runDue();
  assert.equal(calls.length, 5);
  assert.equal(queue.list().length, 0);
});

test("with every slot busy, a due job arms no timer and runs once a slot is free", async (t) => {
  const release = [];
  const { queue, clock, calls } = setup(t, { options: { concurrency: 2 }, handleJob: () => new Promise((r) => release.push(r)) });
  // Record every timer delay the queue asks for (the fake timers are shared by reference).
  const delays = [];
  const setTimeoutFake = clock.timers.setTimeout;
  clock.timers.setTimeout = (fn, ms) => {
    delays.push(ms);
    return setTimeoutFake(fn, ms);
  };
  for (const id of ["a", "b", "c"]) await queue.enqueue(job(id));
  queue.start();
  t.after(() => queue.stop(0));
  await flush();
  assert.equal(queue.active, 2);
  assert.deepEqual(calls.map((c) => c.job.id), ["a", "b"]);
  // "c" is due and waits for a slot: only the two delivery timeouts are pending, no pump timer.
  assert.deepEqual(delays, [queue.jobTimeoutMs, queue.jobTimeoutMs]);
  assert.equal(clock.pending(), 2);
  await clock.advance(1_000);
  assert.deepEqual(delays, [queue.jobTimeoutMs, queue.jobTimeoutMs], "no timer while every slot is busy");
  assert.equal(calls.length, 2);
  // A job enqueued meanwhile, due or delayed, does not arm one either.
  await queue.enqueue(job("d"));
  await queue.enqueue(job("e"), { delaySeconds: 30 });
  assert.equal(delays.length, 2);

  release[0]();
  await flush();
  assert.deepEqual(calls.map((c) => c.job.id), ["a", "b", "c"]);
  assert.equal(queue.active, 2);
  release[1]();
  release[2]();
  await flush();
  assert.deepEqual(calls.map((c) => c.job.id), ["a", "b", "c", "d"]);
  // With a slot free again the delayed job gets its timer.
  assert.equal(delays.at(-1), 30_000);
  release[3]();
  await clock.advance(30_000);
  assert.deepEqual(calls.map((c) => c.job.id), ["a", "b", "c", "d", "e"]);
  release[4]();
  await flush();
  assert.equal(queue.list().length, 0);
  assert.equal(queue.active, 0);
});

test("a database error in a timer callback or after a delivery is logged and backed off, never thrown", async (t) => {
  const { db, queue, clock, calls, logs } = setup(t);
  queue.start();
  t.after(() => queue.stop(0));
  await queue.enqueue(job("a"));
  await flush();
  assert.equal(calls.length, 1);
  // The jobs table disappears under the runner: every query of pump/arm fails.
  db.exec("ALTER TABLE jobs RENAME TO jobs_away");
  await clock.advance(60_000); // the poll timer fires: must not throw out of the timer
  assert.match(logs.text(), /job queue error, retrying later/);
  const errorsAt = () => logs.parsed().filter((l) => l.msg === "job queue error, retrying later").length;
  const n = errorsAt();
  await clock.advance(999);
  assert.equal(errorsAt(), n, "no retry before the backoff");
  await clock.advance(1);
  assert.equal(errorsAt(), n + 1);
  assert.equal(logs.parsed().filter((l) => l.msg === "job queue error, retrying later").at(-1).fields.consecutiveErrors, n + 1);
  db.exec("ALTER TABLE jobs_away RENAME TO jobs");
  await clock.advance(60_000);
  await queue.enqueue(job("b"));
  await flush();
  assert.equal(calls.length, 2);
});

test("a failing acknowledgement does not escape as an unhandled rejection", async (t) => {
  const { db, queue, calls, logs } = setup(t);
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  db.exec("CREATE TRIGGER jobs_fail BEFORE DELETE ON jobs BEGIN SELECT RAISE(FAIL, 'no ack'); END;");
  queue.start();
  t.after(() => queue.stop(0));
  await queue.enqueue(job("a"));
  await flush(20);
  assert.equal(calls.length, 1);
  assert.match(logs.text(), /job runner error/);
  // The pump after the delivery fails too.
  db.exec("DROP TRIGGER jobs_fail; ALTER TABLE jobs RENAME TO jobs_away");
  await queue.enqueue(job("b")).catch(() => {});
  await flush(20);
  assert.deepEqual(unhandled, []);
});

const failWrites = (db, event, table) => db.exec(`CREATE TRIGGER fail_${event} BEFORE ${event} ON ${table} BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END;`);
const allowWrites = (db, event) => db.exec(`DROP TRIGGER fail_${event}`);

test("a result that could not be recorded is written once the database works again, without a second run", async (t) => {
  const { db, queue, clock, calls, logs } = setup(t);
  queue.start();
  failWrites(db, "DELETE", "jobs");
  await queue.enqueue(job("a"));
  await flush();
  assert.equal(calls.length, 1);
  await clock.advance(10_000);
  assert.notEqual(queue.list()[0].lease, null, "still held: it must not run again");
  assert.match(logs.text(), /job runner error/);
  allowWrites(db, "DELETE");
  await clock.advance(60_000);
  assert.equal(queue.list().length, 0);
  assert.equal(calls.length, 1);
  assert.equal(queue.active, 0);
  await queue.stop(0);
});

test("a failed delivery whose retry could not be recorded is delivered again without a restart", async (t) => {
  const { db, queue, clock, calls } = setup(t, { handleJob: async (_job, n) => (n === 1 ? Promise.reject(new Error("boom")) : undefined) });
  queue.start();
  await queue.enqueue(job("a"), { delaySeconds: 1 });
  // The claim is an UPDATE too, so only the one that ends the lease fails.
  db.exec("CREATE TRIGGER fail_retry BEFORE UPDATE ON jobs WHEN NEW.lease IS NULL BEGIN SELECT RAISE(FAIL, 'database is locked'); END;");
  await clock.advance(3_000);
  assert.equal(calls.length, 1);
  db.exec("DROP TRIGGER fail_retry");
  await clock.advance(60_000);
  assert.equal(calls.length, 2);
  assert.equal(queue.list().length, 0);
  await queue.stop(0);
});

test("stop tries an unrecorded result at once, and does not write after its grace period", async (t) => {
  const { db, queue, clock, calls } = setup(t);
  queue.start();
  failWrites(db, "DELETE", "jobs");
  await queue.enqueue(job("a"));
  await clock.advance(20_000); // the next try is several seconds away
  allowWrites(db, "DELETE");
  await queue.stop(1_000);
  assert.equal(queue.list().length, 0);
  assert.equal(calls.length, 1);

  queue.start();
  failWrites(db, "DELETE", "jobs");
  await queue.enqueue(job("b"));
  await flush();
  await queue.stop(20);
  allowWrites(db, "DELETE");
  await clock.advance(120_000);
  assert.equal(queue.list().length, 1, "left for the next start, which counts it as a failed delivery");
  assert.equal(queue.active, 0);
});
