// The forwarder (requirements v1 §7): for every dispatch, applies the pre-filters and rules of
// gateway filter rules v1 §2 with the tracked state of §5, builds the gateway protocol v1 envelope
// and hands it to the durable outbox. `d` is never logged (§2 step 3).
//
// The Gateway session counts an event as received once onDispatch returns, so a RESUME never brings
// it again. An event the outbox cannot store (the database is busy or full) is therefore held in
// memory, with the matching events after it, and stored in order once a retry with exponential
// backoff (1 s up to 60 s) succeeds. At most `maxHeldEvents` are held, the oldest dropped first.
import { compileGatewayRules } from "../../../../tools/gateway-filter.mjs";
import { defaultTimers, errorMessage } from "../util.mjs";
import { buildBody, eventId, rawMember } from "./envelope.mjs";

const STORE_BACKOFF_MS = Object.freeze({ base: 1_000, max: 60_000 });

export function createForwarder({ gateway, tracker, outbox, appId, log, now = () => Date.now(), timers = defaultTimers, maxHeldEvents = 10_000, onFatal = () => {} }) {
  const rules = compileGatewayRules(gateway.rules);
  const ruleEvents = new Set(gateway.rules.flatMap((r) => r.events));
  const stats = { dispatches: 0, matched: 0, queued: 0, duplicates: 0, unidentifiable: 0 };
  // gateway protocol v1 §3: session-based event ids use the session_id of the READY that started
  // the Gateway session; a RESUME keeps the session, so it keeps the id of a redelivered dispatch.
  let sessionId = null;
  const held = []; // { id, body } not stored yet, oldest first
  let storeErrors = 0;
  let storeTimer = null;

  function store({ id, body }) {
    if (outbox.add(id, body)) stats.queued++;
    else stats.duplicates++;
  }

  /** Stores the held events in order; false when the outbox still fails. */
  function storeHeld() {
    try {
      while (held.length > 0) {
        store(held[0]);
        held.shift();
      }
      storeErrors = 0;
      return true;
    } catch (err) {
      storeErrors += 1;
      const wait = Math.min(STORE_BACKOFF_MS.base * 2 ** Math.min(storeErrors - 1, 16), STORE_BACKOFF_MS.max);
      log.error("gateway events could not be stored, retrying later", { error: errorMessage(err), held: held.length, consecutiveErrors: storeErrors, inSeconds: wait / 1000 });
      storeTimer = timers.setTimeout(() => {
        storeTimer = null;
        storeHeld();
      }, wait);
      return false;
    }
  }

  function onDispatch({ t, s, d, raw }) {
    stats.dispatches++;
    if (t === "READY") {
      sessionId = typeof d?.session_id === "string" ? d.session_id : null;
      const user = d?.user?.id;
      const app = d?.application?.id;
      if (typeof user === "string") tracker.setUser(user);
      if (appId && typeof app === "string" && app !== appId) {
        log.error("the Gateway session belongs to another application than the configured one", { expected: appId, got: app });
        onFatal(new Error("application id mismatch"));
      }
    }
    if (typeof t !== "string") return;
    const receivedAt = new Date(now()).toISOString();
    let reason = null;
    if (ruleEvents.has(t) && d !== null && typeof d === "object") {
      reason = rules.decide({ t, d, bot: tracker.facts(d) });
    }
    // §2 step 4: state updates after the rules for this event.
    tracker.apply(t, d);
    if (reason === null) return;
    stats.matched++;
    const id = eventId(appId, t, d, { sessionId, seq: s });
    if (id === null) {
      stats.unidentifiable++;
      log.warn("gateway event matched but has no event id (gateway protocol v1 §3), not delivered", { type: t, reason });
      return;
    }
    // Forward `d` as received (gateway protocol v1 §1.2); re-serialize only if extraction fails.
    let rawData = typeof raw === "string" ? rawMember(raw, "d") : null;
    if (rawData !== null) {
      try {
        const check = JSON.parse(rawData);
        if (check === null || typeof check !== "object" || Array.isArray(check)) rawData = null;
      } catch {
        rawData = null;
      }
    }
    if (rawData === null) rawData = JSON.stringify(d);
    const body = buildBody({ id, appId, type: t, reason, seq: s, receivedAt, rawData });
    if (held.length >= maxHeldEvents) log.warn("too many gateway events wait to be stored, oldest event dropped", { eventId: held.shift().id });
    held.push({ id, body });
    if (storeTimer === null) storeHeld();
  }

  /** Tries the held events a last time (called on shutdown, after the Gateway session closed). */
  function stop() {
    if (storeTimer !== null) timers.clearTimeout(storeTimer);
    storeTimer = null;
    if (held.length === 0 || storeHeld()) return;
    timers.clearTimeout(storeTimer);
    storeTimer = null;
    log.error("gateway events lost: they could not be stored before the stop", { count: held.length });
  }

  return { onDispatch, stop, stats, ruleErrors: rules.errors };
}
