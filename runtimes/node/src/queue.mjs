// The job queue: the `enqueue` port (js-module v1 §4.2) and the runner that calls
// `app.handleJob` (js-module v1 §3.2), following requirements v1 §5.
//
// - Jobs are rows of the runtime database (synchronous = FULL): once `enqueue` resolves the job
//   survives a crash or restart.
// - Delays have 1-second granularity, 0..maxDelaySeconds; anything else is rejected, never clamped.
// - A failed delivery (rejection, timeout, host abort) is retried with exponential backoff until it
//   has failed `minAttempts` times, then the job is discarded with a log line without payload.
// - A rejection carrying `retryAfterSeconds` (finite, >= 0) redelivers the same job no earlier than
//   min(retryAfterSeconds, maxDelaySeconds) seconds later and does not count as an attempt.
// - Failed jobs are not kept for inspection.
// - An error of the runner itself (for example the database failing while claiming or re-arming)
//   is logged and retried on a timer with exponential backoff (1 s up to 60 s); it never escapes a
//   timer callback or a promise nobody awaits.
// - A result that cannot be recorded (acknowledge, retry, discard) is kept in memory with its lease
//   and slot, and written again with the same backoff: the job neither runs twice nor gets stuck.
//   Only one still unrecorded when the runner stops counts as a failed delivery at the next start.
import { MAX_TIMER_MS, defaultTimers, errorMessage, utf8Length, withTimeout } from "./util.mjs";

const TABLES = `
CREATE TABLE IF NOT EXISTS jobs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  run_at INTEGER NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  lease INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs (lease, run_at);`;

export const QUEUE_DEFAULTS = Object.freeze({ concurrency: 4, maxQueued: 100_000, backoffBaseMs: 5_000, backoffMaxMs: 10 * 60_000, pollMs: 60_000, errorBackoffBaseMs: 1_000, errorBackoffMaxMs: 60_000 });

/** The value a rejection asks to be redelivered after (js-module v1 §3.2), or null. */
export function retryAfterSecondsOf(err) {
  if (err === null || (typeof err !== "object" && typeof err !== "function")) return null;
  let v;
  try {
    v = err.retryAfterSeconds;
  } catch {
    return null;
  }
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/**
 * @param {object} o
 * @param {import("node:sqlite").DatabaseSync} o.db runtime database
 * @param {object} o.queue requirements.queue
 */
export function createQueue({ db, queue: req, handleJob, log, now = () => Date.now(), timers = defaultTimers, random = Math.random, options = {} }) {
  const opts = { ...QUEUE_DEFAULTS, ...options };
  db.exec(TABLES);
  const maxAttempts = Math.max(req.minAttempts, opts.maxAttempts ?? 0);
  // requirements v1 §5 minJobMinutes: a delivery may run at least that long; one more minute of
  // grace before the runtime gives up on it.
  const jobTimeoutMs = req.minJobMinutes * 60_000 + 60_000;

  const q = {
    count: db.prepare("SELECT COUNT(*) AS n FROM jobs"),
    insert: db.prepare("INSERT INTO jobs (job_id, type, payload, run_at, created_at) VALUES (?, ?, ?, ?, ?)"),
    next: db.prepare("SELECT seq, job_id, type, payload, failures FROM jobs WHERE lease IS NULL AND run_at <= ? ORDER BY run_at, seq LIMIT 1"),
    claim: db.prepare("UPDATE jobs SET lease = ? WHERE seq = ? AND lease IS NULL"),
    nextDue: db.prepare("SELECT MIN(run_at) AS t FROM jobs WHERE lease IS NULL"),
    ack: db.prepare("DELETE FROM jobs WHERE seq = ? AND lease = ?"),
    retry: db.prepare("UPDATE jobs SET lease = NULL, run_at = ?, failures = ? WHERE seq = ? AND lease = ?"),
    leased: db.prepare("SELECT seq, job_id, type, failures FROM jobs WHERE lease IS NOT NULL"),
    drop: db.prepare("DELETE FROM jobs WHERE seq = ?"),
    release: db.prepare("UPDATE jobs SET lease = NULL, run_at = ?, failures = ? WHERE seq = ?"),
    list: db.prepare("SELECT seq, job_id, type, run_at, failures, lease FROM jobs ORDER BY seq"),
  };

  let leaseCounter = 0;
  let active = 0;
  let started = false;
  let timer = null;
  let errors = 0; // consecutive runner errors
  let pumpSoon = false;
  const inflight = new Set();
  let stopping = false; // stop() was called: retry unrecorded results soon
  let abandoned = false; // stop() is over: write nothing any more
  const waiting = new Set(); // wakes the deliveries waiting to record their result again

  const errorWaitMs = (n) => Math.min(opts.errorBackoffBaseMs * 2 ** Math.min(n - 1, 16), opts.errorBackoffMaxMs);

  /** Runs `write` until it succeeds; returns its result, or null when the runner stopped first. */
  async function record(row, write) {
    for (let n = 1; !abandoned; n++) {
      try {
        return write();
      } catch (err) {
        const wait = stopping ? opts.errorBackoffBaseMs : errorWaitMs(n);
        log.error("job runner error, the result will be recorded later", { jobId: row.job_id, error: errorMessage(err), consecutiveErrors: n, inSeconds: wait / 1000 });
        if (abandoned) break;
        await new Promise((resolve) => {
          const wake = () => {
            timers.clearTimeout(id);
            waiting.delete(wake);
            resolve();
          };
          const id = timers.setTimeout(wake, wait);
          waiting.add(wake);
        });
      }
    }
    log.warn("the result of a job could not be recorded; it counts as a failed delivery at the next start", { jobId: row.job_id, type: row.type });
    return null;
  }

  const backoffMs = (failures) => {
    const base = Math.min(opts.backoffBaseMs * 2 ** Math.max(0, failures - 1), opts.backoffMaxMs);
    return Math.round(base * (0.5 + random() * 0.5));
  };

  function giveUp(row, failures) {
    q.drop.run(row.seq);
    // requirements v1 §5: discard and log that it did, without the payload.
    log.warn("job discarded after failed deliveries", { jobId: row.job_id, type: row.type, attempts: failures });
  }

  async function deliver(row, lease) {
    active += 1;
    const job = Object.freeze({ id: row.job_id, type: row.type, payload: JSON.parse(row.payload) });
    try {
      const outcome = await withTimeout(Promise.resolve().then(() => handleJob(job)), timers, jobTimeoutMs);
      if (!outcome.timedOut && !outcome.rejected) {
        await record(row, () => q.ack.run(row.seq, lease));
        return;
      }
      const ras = outcome.rejected ? retryAfterSecondsOf(outcome.error) : null;
      if (ras !== null) {
        // Delayed redelivery: not an attempt (js-module v1 §3.2).
        const wait = Math.ceil(Math.min(ras, req.maxDelaySeconds) * 1000);
        const runAt = now() + wait;
        await record(row, () => q.retry.run(runAt, row.failures, row.seq, lease));
        log.debug("job redelivery requested", { jobId: row.job_id, type: row.type, afterSeconds: wait / 1000 });
        return;
      }
      const failures = row.failures + 1;
      log.warn(outcome.timedOut ? "job delivery timed out" : "job delivery failed", {
        jobId: row.job_id,
        type: row.type,
        attempt: failures,
        ...(outcome.rejected ? { error: errorMessage(outcome.error) } : {}),
      });
      if (failures >= maxAttempts) {
        // The row may already be gone (another delivery acknowledged it); only drop our lease.
        const r = await record(row, () => q.ack.run(row.seq, lease));
        if (r !== null && r.changes > 0) log.warn("job discarded after failed deliveries", { jobId: row.job_id, type: row.type, attempts: failures });
      } else {
        const runAt = now() + backoffMs(failures);
        await record(row, () => q.retry.run(runAt, failures, row.seq, lease));
      }
    } catch (err) {
      // Only a runtime fault other than a failed write (see record()) gets here; the lease stays
      // and the job counts as a failed delivery at the next start.
      log.error("job runner error", { jobId: row.job_id, error: errorMessage(err) });
    } finally {
      active -= 1;
      pumpAfterDelivery();
    }
  }

  /**
   * Pumps in a later turn of the event loop. Pumping at once would chain deliveries in microtasks
   * alone when a handler does no I/O, and a job that is due again at once (retryAfterSeconds 0)
   * would then keep timers, HTTP and the Gateway from ever running.
   */
  function pumpAfterDelivery() {
    if (!started || pumpSoon) return;
    pumpSoon = true;
    setImmediate(() => {
      pumpSoon = false;
      if (started) safePump();
    });
  }

  /** Claims due jobs up to the concurrency limit; returns the deliveries started. */
  function pump() {
    const startedNow = [];
    // deliver() takes its slot (`active`) before it first awaits, so `active` alone is the number
    // of busy slots; `startedNow` is only what runDue() waits for.
    while (active < opts.concurrency) {
      const row = q.next.get(now());
      if (!row) break;
      const lease = ++leaseCounter;
      if (q.claim.run(lease, row.seq).changes === 0) continue;
      const p = deliver(row, lease);
      inflight.add(p);
      p.catch(() => {}).finally(() => inflight.delete(p));
      startedNow.push(p);
    }
    arm();
    errors = 0;
    return startedNow;
  }

  /** pump() that never throws: a runner error is logged and retried after a backoff. */
  function safePump() {
    try {
      return pump();
    } catch (err) {
      errors += 1;
      const wait = errorWaitMs(errors);
      log.error("job queue error, retrying later", { error: errorMessage(err), consecutiveErrors: errors, inSeconds: wait / 1000 });
      if (started) {
        if (timer !== null) timers.clearTimeout(timer);
        timer = timers.setTimeout(() => {
          timer = null;
          safePump();
        }, wait);
      }
      return [];
    }
  }

  function arm() {
    if (!started) return;
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
    // Every slot is busy: nothing can start before a delivery ends, and the end of a delivery pumps
    // and arms again (deliver's `finally`). A timer here would fire at once for a job that is
    // already due, find no free slot and arm again, spinning until a slot is free.
    if (active >= opts.concurrency) return;
    const t = q.nextDue.get().t;
    const wait = t === null ? opts.pollMs : Math.min(Math.max(0, t - now()), opts.pollMs, MAX_TIMER_MS);
    timer = timers.setTimeout(() => {
      timer = null;
      safePump();
    }, wait);
  }

  return {
    maxAttempts,
    jobTimeoutMs,
    /** The `enqueue` port (js-module v1 §4.2). */
    async enqueue(job, options) {
      if (job === null || typeof job !== "object") throw new TypeError("job must be an object { id, type, payload }");
      const { id, type, payload } = job;
      if (typeof id !== "string" || id.length === 0 || utf8Length(id) > 512) throw new TypeError("job.id must be a non-empty string of at most 512 UTF-8 bytes (js-module v1 §3)");
      if (typeof type !== "string" || type.length === 0 || utf8Length(type) > 64) throw new TypeError("job.type must be a non-empty string of at most 64 UTF-8 bytes (js-module v1 §3)");
      const text = JSON.stringify(payload);
      if (text === undefined) throw new TypeError("job.payload must be JSON-serializable");
      if (utf8Length(text) > req.maxPayloadBytes) throw new RangeError(`job payload is larger than maxPayloadBytes ${req.maxPayloadBytes} (requirements v1 §5)`);
      let delaySeconds = 0;
      if (options !== undefined && options !== null) {
        if (typeof options !== "object") throw new TypeError("enqueue options must be an object");
        if (options.delaySeconds !== undefined) delaySeconds = options.delaySeconds;
      }
      // js-module v1 §4.2: an integer 0..maxDelaySeconds; a value that cannot be honoured rejects.
      if (!Number.isInteger(delaySeconds) || delaySeconds < 0 || delaySeconds > req.maxDelaySeconds) {
        throw new RangeError(`delaySeconds must be an integer from 0 to ${req.maxDelaySeconds} (js-module v1 §4.2)`);
      }
      if (q.count.get().n >= opts.maxQueued) throw new Error(`the job queue is full (${opts.maxQueued} jobs)`);
      q.insert.run(id, type, text, now() + delaySeconds * 1000, now());
      // The job is stored: a runner error from here on is the runner's, not the caller's.
      if (started && delaySeconds === 0) safePump();
      else if (started) {
        try {
          arm();
        } catch {
          safePump();
        }
      }
    },
    /** Starts the runner. Jobs leased when the process stopped count as failed deliveries (host abort). */
    start() {
      stopping = false;
      abandoned = false;
      for (const row of q.leased.all()) {
        const failures = row.failures + 1;
        if (failures >= maxAttempts) giveUp(row, failures);
        else q.release.run(now() + backoffMs(failures), failures, row.seq);
      }
      started = true;
      safePump();
    },
    /** Stops claiming jobs; running deliveries go on, and new jobs are stored for the next start. */
    pause() {
      started = false;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
    },
    /** Claims every due job (up to concurrency) and waits for those deliveries. For tests. */
    async runDue() {
      await Promise.all(safePump());
    },
    /** Stops claiming jobs and waits up to `graceMs` for running deliveries and unrecorded results. */
    async stop(graceMs = 10_000) {
      started = false;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
      stopping = true;
      for (const wake of [...waiting]) wake();
      if (inflight.size > 0) await withTimeout(Promise.allSettled([...inflight]), defaultTimers, graceMs);
      abandoned = true;
      for (const wake of [...waiting]) wake();
    },
    list: () => q.list.all(),
    get active() {
      return active;
    },
  };
}
