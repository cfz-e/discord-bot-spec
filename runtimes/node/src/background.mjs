// js-module v1 §3.3: `ctx.waitUntil` for `app.fetch`. Work passed to it keeps running in this process after the
// response is sent, for as long as the process lives. On shutdown the runtime waits up to `graceMs` for it and then
// abandons it: the specification lets a runtime stop such work at any time, and the bot made it durable first.
import { defaultTimers, errorMessage } from "./util.mjs";

export const BACKGROUND_GRACE_MS = 30_000;

export function createBackground({ log, timers = defaultTimers, graceMs = BACKGROUND_GRACE_MS }) {
  const pending = new Set();
  let closed = false;

  function track(work) {
    // After shutdown has started, new work is ignored (§3.3: calls after that MAY be ignored).
    if (closed) return;
    const p = Promise.resolve(work)
      .then(
        () => undefined,
        // §3.3: a rejection is logged (without request bodies) and reported nowhere else.
        (err) => log.warn("background work failed", { error: errorMessage(err) }),
      )
      .finally(() => pending.delete(p));
    pending.add(p);
  }

  return {
    /** The `ctx` passed as the second argument of `app.fetch`. `waitUntil` never throws. */
    context() {
      return Object.freeze({
        waitUntil(work) {
          try {
            track(work);
          } catch (err) {
            log.warn("background work could not be tracked", { error: errorMessage(err) });
          }
        },
      });
    },
    get pending() {
      return pending.size;
    },
    /** Stops accepting work and waits up to `graceMs` for what is running. */
    async drain() {
      closed = true;
      if (pending.size === 0) return;
      let timer;
      const timeout = new Promise((resolve) => {
        timer = timers.setTimeout(resolve, graceMs);
      });
      await Promise.race([Promise.all([...pending]), timeout]);
      timers.clearTimeout(timer);
      if (pending.size > 0) log.warn("background work still running at shutdown; abandoned", { count: pending.size });
    },
  };
}
