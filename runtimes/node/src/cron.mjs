// Five-field cron, evaluated in UTC (requirements v1 §6), and the scheduler that calls
// `app.handleScheduled()` without overlapping runs.
import { MAX_TIMER_MS, defaultTimers, errorMessage, withTimeout } from "./util.mjs";

/** How long stop() waits for a running scheduled run before giving up on it. */
export const STOP_GRACE_MS = 30_000;

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day-of-week", min: 0, max: 6 },
];

function parseField(text, { name, min, max }) {
  const values = new Set();
  for (const item of text.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
    if (!m) throw new Error(`cron ${name}: invalid item "${item}"`);
    let lo;
    let hi;
    if (m[1] === "*") {
      lo = min;
      hi = max;
    } else {
      lo = Number(m[2]);
      // `N/S` means N..max in steps of S, as in traditional cron.
      hi = m[3] !== undefined ? Number(m[3]) : m[4] !== undefined ? max : lo;
    }
    const step = m[4] !== undefined ? Number(m[4]) : 1;
    if (lo < min || hi > max || lo > max) throw new Error(`cron ${name}: ${item} is outside ${min}-${max}`);
    if (lo > hi) throw new Error(`cron ${name}: range ${item} has N > M (requirements v1 §6)`);
    if (step < 1) throw new Error(`cron ${name}: step must be at least 1`);
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return values;
}

/** Parses a requirements v1 §6 expression. Throws on anything outside the grammar. */
export function parseCron(expr) {
  if (typeof expr !== "string") throw new Error("cron must be a string");
  const parts = expr.split(" ");
  if (parts.length !== 5) throw new Error("cron must have five fields separated by one space");
  const [minute, hour, dom, month, dow] = parts.map((p, i) => parseField(p, FIELDS[i]));
  // Day-of-month and day-of-week: when both are restricted (neither is "*"), either matches.
  return { minute, hour, dom, month, dow, domStar: parts[2] === "*", dowStar: parts[4] === "*" };
}

function dayMatches(c, date) {
  const dom = c.dom.has(date.getUTCDate());
  const dow = c.dow.has(date.getUTCDay());
  if (c.domStar && c.dowStar) return true;
  if (c.domStar) return dow;
  if (c.dowStar) return dom;
  return dom || dow;
}

/** Whether the minute containing `ms` (UTC) is selected. */
export function cronMatches(c, ms) {
  const d = new Date(ms);
  return c.minute.has(d.getUTCMinutes()) && c.hour.has(d.getUTCHours()) && c.month.has(d.getUTCMonth() + 1) && dayMatches(c, d);
}

/** The first selected minute strictly after `afterMs`, or null if none within five years. */
export function nextCronTime(c, afterMs) {
  let t = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const limit = t + 5 * 366 * 24 * 3600_000;
  while (t <= limit) {
    const d = new Date(t);
    const y = d.getUTCFullYear();
    const mo = d.getUTCMonth();
    if (!c.month.has(mo + 1)) {
      t = Date.UTC(y, mo + 1, 1);
      continue;
    }
    if (!dayMatches(c, d)) {
      t = Date.UTC(y, mo, d.getUTCDate() + 1);
      continue;
    }
    if (!c.hour.has(d.getUTCHours())) {
      t = Date.UTC(y, mo, d.getUTCDate(), d.getUTCHours() + 1);
      continue;
    }
    if (!c.minute.has(d.getUTCMinutes())) {
      t += 60_000;
      continue;
    }
    return t;
  }
  return null;
}

/**
 * Calls `handler` at the times `cron` selects. A run that is due while the previous one is still
 * running is skipped (requirements v1 §6: SHOULD NOT overlap); missed runs are not made up.
 */
export function createScheduler({ cron, handler, log, now = () => Date.now(), timers = defaultTimers }) {
  const c = parseCron(cron);
  let timer = null;
  let running = null;
  let stopped = true;
  let next = null;

  function arm() {
    if (stopped) return;
    next = nextCronTime(c, now());
    if (next === null) {
      log.warn("schedule never fires again", { cron });
      return;
    }
    timer = timers.setTimeout(fire, Math.min(Math.max(0, next - now()), MAX_TIMER_MS));
  }

  function fire() {
    timer = null;
    if (stopped) return;
    if (now() < next) {
      // Woke early (long wait split, or clock moved): wait again for the same time.
      timer = timers.setTimeout(fire, Math.min(next - now(), MAX_TIMER_MS));
      return;
    }
    if (running) {
      log.warn("scheduled run skipped: the previous run is still running", { cron });
    } else {
      running = Promise.resolve()
        .then(() => handler())
        .catch((err) => log.warn("scheduled run failed", { error: errorMessage(err) }))
        .finally(() => {
          running = null;
        });
    }
    arm();
  }

  return {
    start() {
      stopped = false;
      arm();
    },
    /** Stops firing and waits at most `graceMs` for a running run (which is not cancelled). */
    async stop(graceMs = STOP_GRACE_MS) {
      stopped = true;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
      if (!running) return;
      const outcome = await withTimeout(running, defaultTimers, graceMs);
      if (outcome.timedOut) log.warn("scheduled run still running at shutdown, not waiting for it", { cron, seconds: graceMs / 1000 });
    },
    /** The next selected time, for status output. */
    get next() {
      return next;
    },
    get running() {
      return running !== null;
    },
  };
}
