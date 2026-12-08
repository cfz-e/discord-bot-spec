// The forwarder (requirements v1 §7): for every dispatch, applies the pre-filters and rules of
// gateway filter rules v1 §2 with the tracked state of §5, builds the gateway protocol v1 envelope
// and hands it to the durable outbox. `d` is never logged (§2 step 3).
import { compileGatewayRules } from "../../../../tools/gateway-filter.mjs";
import { buildBody, eventId, rawMember } from "./envelope.mjs";

export function createForwarder({ gateway, tracker, outbox, appId, log, now = () => Date.now(), onFatal = () => {} }) {
  const rules = compileGatewayRules(gateway.rules);
  const ruleEvents = new Set(gateway.rules.flatMap((r) => r.events));
  const stats = { dispatches: 0, matched: 0, queued: 0, duplicates: 0, unidentifiable: 0 };
  // gateway protocol v1 §3: session-based event ids use the session_id of the READY that started
  // the Gateway session; a RESUME keeps the session, so it keeps the id of a redelivered dispatch.
  let sessionId = null;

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
    if (outbox.add(id, body)) stats.queued++;
    else stats.duplicates++;
  }

  return { onDispatch, stats, ruleErrors: rules.errors };
}
