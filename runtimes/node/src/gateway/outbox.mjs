// Durable delivery of Gateway events to the bot's /gateway-events route (gateway protocol v1 §5).
//
// - Every event to deliver is first written to the runtime database (outbox), so events accepted
//   before a crash or restart are delivered afterwards.
// - Each attempt is signed anew (new timestamp, §1.1) and handed to `app.fetch` in-process
//   (requirements v1 §3 "private channel"); 10 seconds timeout.
// - 2xx: done. 408, 429 (Retry-After honoured), 5xx, timeout, error: retried after 10 s, 30 s,
//   2 min, 10 min, 30 min — 6 deliveries at most. Any other status: not retried.
// - The outbox is bounded (`maxEvents`, default 10000): when full, the oldest event is dropped with
//   a warning (event id only, never data).
// - At most once per bot (§2): the ids of events the outbox finished with are kept for 24 hours
//   (at most `maxDeliveredIds`, default 100000, oldest forgotten first) and a re-added id is ignored.
// - A delivery that timed out keeps counting against `maxUnsettled` (default 4 × concurrency) until
//   the bot's handler settles, so handlers that never finish cannot pile up without bound.
// - An error of the outbox itself (for example the database failing) is logged and retried on a
//   timer with exponential backoff (1 s up to 60 s), never immediately.
import { MAX_TIMER_MS, defaultTimers, errorMessage, withTimeout } from "../util.mjs";

export const RETRY_SCHEDULE_S = Object.freeze([10, 30, 120, 600, 1800]);
export const MAX_DELIVERIES = 6;
export const DELIVERY_TIMEOUT_MS = 10_000;
export const DELIVERED_RETENTION_MS = 24 * 3600_000;
export const ERROR_BACKOFF_MS = Object.freeze({ base: 1_000, max: 60_000 });
const MAX_RETRY_AFTER_S = 3600;
const PRUNE_EVERY = 100;

const TABLES = `
CREATE TABLE IF NOT EXISTS outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_due ON outbox (next_at);
CREATE TABLE IF NOT EXISTS outbox_delivered (
  event_id TEXT PRIMARY KEY,
  delivered_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_delivered_at ON outbox_delivered (delivered_at);`;

/** Seconds from a Retry-After header (delta-seconds or HTTP-date), or null. */
export function parseRetryAfter(value, nowMs) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v);
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.max(0, Math.ceil((t - nowMs) / 1000));
}

/** "done" | "retry" | "drop" for a response status (§5). */
export function classifyStatus(status) {
  if (status >= 200 && status < 300) return "done";
  if (status === 408 || status === 429 || status >= 500) return "retry";
  return "drop";
}

export function createOutbox({ db, signer, deliver, log, now = () => Date.now(), timers = defaultTimers, maxEvents = 10_000, concurrency = 4, maxUnsettled = concurrency * 4, maxDeliveredIds = 100_000 }) {
  db.exec(TABLES);
  const q = {
    insert: db.prepare("INSERT OR IGNORE INTO outbox (event_id, body, next_at, created_at) VALUES (?, ?, ?, ?)"),
    count: db.prepare("SELECT COUNT(*) AS n FROM outbox"),
    oldest: db.prepare("SELECT seq, event_id FROM outbox ORDER BY seq LIMIT 1"),
    due: db.prepare("SELECT seq, event_id, body, attempts FROM outbox WHERE next_at <= ? ORDER BY next_at, seq LIMIT ?"),
    nextDue: db.prepare("SELECT seq, next_at FROM outbox ORDER BY next_at, seq LIMIT ?"),
    del: db.prepare("DELETE FROM outbox WHERE seq = ?"),
    retry: db.prepare("UPDATE outbox SET attempts = ?, next_at = ? WHERE seq = ?"),
    list: db.prepare("SELECT seq, event_id, attempts, next_at FROM outbox ORDER BY seq"),
    delivered: db.prepare("SELECT 1 AS x FROM outbox_delivered WHERE event_id = ? AND delivered_at > ?"),
    markDelivered: db.prepare("INSERT OR REPLACE INTO outbox_delivered (event_id, delivered_at) VALUES (?, ?)"),
    pruneOld: db.prepare("DELETE FROM outbox_delivered WHERE delivered_at <= ?"),
    pruneMany: db.prepare("DELETE FROM outbox_delivered WHERE event_id IN (SELECT event_id FROM outbox_delivered ORDER BY delivered_at DESC, rowid DESC LIMIT -1 OFFSET ?)"),
  };
  const inflight = new Map(); // seq -> promise
  let unsettled = 0; // bot handlers called and not settled yet, timed-out ones included
  let started = false;
  let timer = null;
  let errors = 0; // consecutive outbox errors
  let backoffUntil = 0;
  let sincePrune = 0;
  let capWarned = false;
  const stats = { delivered: 0, retried: 0, dropped: 0, gaveUp: 0, evicted: 0, duplicates: 0, errors: 0 };

  function prune() {
    q.pruneOld.run(now() - DELIVERED_RETENTION_MS);
    q.pruneMany.run(maxDeliveredIds);
    sincePrune = 0;
  }

  /** Removes a finished event and remembers its id, in one transaction. */
  function finish(row) {
    db.exec("BEGIN IMMEDIATE");
    try {
      q.del.run(row.seq);
      q.markDelivered.run(row.event_id, now());
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // already rolled back
      }
      throw err;
    }
    if (++sincePrune >= PRUNE_EVERY) prune();
  }

  function failed(err, eventId) {
    errors += 1;
    stats.errors++;
    const waitMs = Math.min(ERROR_BACKOFF_MS.base * 2 ** Math.min(errors - 1, 16), ERROR_BACKOFF_MS.max);
    backoffUntil = now() + waitMs;
    log.error("gateway outbox error, retrying later", { eventId, error: errorMessage(err), consecutiveErrors: errors, inSeconds: waitMs / 1000 });
  }

  async function attempt(row) {
    const { timestamp, signature } = signer.sign(row.body, now());
    const headers = {
      "content-type": "application/json",
      "x-gateway-timestamp": timestamp,
      "x-gateway-signature-ed25519": signature,
      "x-gateway-event-id": row.event_id,
    };
    const abort = new AbortController();
    unsettled += 1;
    const handler = Promise.resolve().then(() => deliver({ body: row.body, headers, signal: abort.signal }));
    handler
      .catch(() => {})
      .finally(() => {
        unsettled -= 1;
        if (started && unsettled === maxUnsettled - 1) safePump();
      });
    const outcome = await withTimeout(handler, timers, DELIVERY_TIMEOUT_MS);
    if (outcome.timedOut) abort.abort(new Error("delivery timed out"));
    let verdict = "retry";
    let retryAfter = null;
    let status = null;
    if (!outcome.timedOut && !outcome.rejected && outcome.value instanceof Response) {
      status = outcome.value.status;
      verdict = classifyStatus(status);
      if (status === 429) retryAfter = parseRetryAfter(outcome.value.headers.get("retry-after"), now());
      outcome.value.body?.cancel().catch(() => {});
    }
    const attempts = row.attempts + 1;
    if (verdict === "done") {
      finish(row);
      stats.delivered++;
      return;
    }
    if (verdict === "drop") {
      finish(row);
      stats.dropped++;
      log.warn("gateway event rejected by the bot, not retried", { eventId: row.event_id, status });
      return;
    }
    if (attempts >= MAX_DELIVERIES) {
      finish(row);
      stats.gaveUp++;
      log.warn("gateway event not delivered after 6 attempts, dropped", { eventId: row.event_id, status, error: outcome.rejected ? errorMessage(outcome.error) : outcome.timedOut ? "timeout" : undefined });
      return;
    }
    let waitS = RETRY_SCHEDULE_S[attempts - 1];
    if (retryAfter !== null) waitS = Math.max(waitS, Math.min(retryAfter, MAX_RETRY_AFTER_S));
    q.retry.run(attempts, now() + waitS * 1000, row.seq);
    stats.retried++;
    log.debug("gateway event delivery will be retried", { eventId: row.event_id, status, attempt: attempts, inSeconds: waitS });
  }

  function pump() {
    const startedNow = [];
    if (now() < backoffUntil) {
      armAt(backoffUntil);
      return startedNow;
    }
    const free = Math.min(concurrency - inflight.size, maxUnsettled - unsettled);
    if (free <= 0 && unsettled >= maxUnsettled && !capWarned) {
      capWarned = true;
      log.warn("gateway outbox paused: too many bot deliveries have not finished", { unsettled, maxUnsettled });
    }
    if (free > 0) {
      capWarned = false;
      for (const row of q.due.all(now(), free + inflight.size)) {
        if (startedNow.length >= free) break;
        if (inflight.has(row.seq)) continue;
        const p = attempt(row).then(
          () => {
            errors = 0;
          },
          (err) => failed(err, row.event_id),
        );
        const settled = p.finally(() => {
          inflight.delete(row.seq);
          if (started) safePump();
        });
        settled.catch(() => {});
        inflight.set(row.seq, settled);
        startedNow.push(settled);
      }
    }
    arm();
    return startedNow;
  }

  /** pump() that never throws: an error is logged and retried after the backoff. */
  function safePump() {
    try {
      return pump();
    } catch (err) {
      failed(err);
      armAt(backoffUntil);
      return [];
    }
  }

  function armAt(t) {
    if (!started) return;
    if (timer !== null) timers.clearTimeout(timer);
    timer = timers.setTimeout(() => {
      timer = null;
      safePump();
    }, Math.min(Math.max(0, t - now()), MAX_TIMER_MS));
  }

  // Arms the timer for the next event not being delivered. With no free slot there is nothing to
  // arm: the delivery (or handler) that frees one pumps again. Never a 0 ms timer for an event
  // that is already in flight.
  function arm() {
    if (!started) return;
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
    if (inflight.size >= concurrency || unsettled >= maxUnsettled) return;
    const next = q.nextDue.all(inflight.size + 1).find((r) => !inflight.has(r.seq));
    if (!next) return;
    armAt(Math.max(next.next_at, backoffUntil));
  }

  return {
    stats,
    /** Accepts an event for delivery. Returns false if it is pending or was delivered in the last 24 hours. */
    add(eventId, body) {
      if (q.delivered.get(eventId, now() - DELIVERED_RETENTION_MS)) {
        stats.duplicates++;
        return false;
      }
      while (q.count.get().n >= maxEvents) {
        const old = q.oldest.get();
        if (!old || inflight.has(old.seq)) break;
        q.del.run(old.seq);
        stats.evicted++;
        log.warn("gateway outbox full, oldest event dropped", { eventId: old.event_id });
      }
      const r = q.insert.run(eventId, body, now(), now());
      if (r.changes > 0 && started) safePump();
      return r.changes > 0;
    },
    start() {
      started = true;
      prune();
      safePump();
    },
    async runDue() {
      await Promise.all(safePump());
    },
    async stop(graceMs = DELIVERY_TIMEOUT_MS + 1000) {
      started = false;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
      if (inflight.size > 0) await withTimeout(Promise.allSettled([...inflight.values()]), defaultTimers, graceMs);
    },
    list: () => q.list.all(),
    get unsettled() {
      return unsettled;
    },
  };
}
