import assert from "node:assert/strict";
import { test } from "node:test";
import { createGatewaySession, createLogger } from "../src/index.mjs";
import { collectLogs, createFakeTimers, fakeDiscordFetch, fakeWebSocketClass, flush, TOKEN } from "./helpers.mjs";

function setup({ remaining, closeHandshake } = {}) {
  const clock = createFakeTimers();
  const WS = fakeWebSocketClass({ closeHandshake });
  const fetch = fakeDiscordFetch({ remaining });
  const logs = collectLogs();
  const dispatches = [];
  const fatals = [];
  const session = createGatewaySession({
    token: TOKEN,
    intents: 37377,
    fetch,
    WebSocket: WS,
    log: createLogger({ write: logs.write, level: "debug", now: clock.now }),
    timers: clock.timers,
    now: clock.now,
    random: () => 0.5,
    onDispatch: (e) => dispatches.push(e),
    onFatal: (err) => fatals.push(err),
  });
  return { clock, WS, fetch, logs, dispatches, fatals, session };
}

const hello = (ws, interval = 40_000) => ws.serverSend({ op: 10, d: { heartbeat_interval: interval } });
const ready = (ws, s = 1) => ws.serverSend({ op: 0, s, t: "READY", d: { session_id: "sess-1", resume_gateway_url: "wss://resume.example.test", user: { id: "100000000000000050" }, application: { id: "100000000000000001" } } });

test("identify with the declared intents, heartbeat with jitter, dispatches with seq", async () => {
  const { clock, WS, fetch, dispatches, session, logs } = setup();
  session.start();
  await flush();
  assert.ok(fetch.calls[0].url.endsWith("/gateway/bot"));
  assert.equal(fetch.calls[0].headers.authorization, `Bot ${TOKEN}`);
  const ws = WS.last;
  assert.equal(ws.url, "wss://gateway.example.test/?v=10&encoding=json");
  hello(ws);
  const identify = ws.sent[0];
  assert.equal(identify.op, 2);
  assert.equal(identify.d.token, TOKEN);
  assert.equal(identify.d.intents, 37377);
  ready(ws, 1);
  ws.serverSend({ op: 0, s: 2, t: "MESSAGE_CREATE", d: { id: "1" } });
  assert.deepEqual(
    dispatches.map((d) => [d.t, d.s]),
    [
      ["READY", 1],
      ["MESSAGE_CREATE", 2],
    ],
  );
  assert.equal(typeof dispatches[1].raw, "string");
  // First heartbeat after interval * jitter (0.5), with the last seq.
  await clock.advance(19_999);
  assert.equal(ws.sent.length, 1);
  await clock.advance(1);
  assert.deepEqual(ws.sent[1], { op: 1, d: 2 });
  ws.serverSend({ op: 11 });
  await clock.advance(40_000);
  assert.deepEqual(ws.sent[2], { op: 1, d: 2 });
  // op 1 from the server: heartbeat at once.
  ws.serverSend({ op: 11 });
  ws.serverSend({ op: 1 });
  assert.deepEqual(ws.sent[3], { op: 1, d: 2 });
  // The token never appears in the log.
  assert.equal(logs.text().includes(TOKEN), false);
  session.stop();
});

test("a missing heartbeat ACK reconnects to the resume URL and RESUMEs", async () => {
  const { clock, WS, session } = setup();
  session.start();
  await flush();
  const ws = WS.last;
  hello(ws, 1000);
  ready(ws, 5);
  await clock.advance(500); // first beat
  await clock.advance(1000); // no ACK -> zombie
  assert.ok(ws.closed);
  await clock.advance(1000);
  const ws2 = WS.last;
  assert.notEqual(ws2, ws);
  assert.equal(ws2.url, "wss://resume.example.test/?v=10&encoding=json");
  hello(ws2, 1000);
  assert.deepEqual(ws2.sent[0], { op: 6, d: { token: TOKEN, session_id: "sess-1", seq: 5 } });
  ws2.serverSend({ op: 0, s: 6, t: "RESUMED", d: {} });
  assert.equal(session.status.resumes, 1);
  session.stop();
});

test("a zombie peer that never ACKs and never answers the close is replaced, and RESUMEd", async () => {
  const { clock, WS, session, logs } = setup({ closeHandshake: false });
  session.start();
  await flush();
  const ws = WS.last;
  hello(ws, 1000);
  ready(ws, 5);
  await clock.advance(500); // first beat, never acknowledged
  await clock.advance(1000); // second beat finds no ACK -> zombie
  assert.ok(ws.closed, "the client closed the zombie socket");
  assert.match(logs.text(), /heartbeat not acknowledged/);
  // No close event ever arrives; a new connection is opened anyway, within the reconnect delay
  // (random() * 1 s).
  assert.equal(WS.instances.length, 1);
  await clock.advance(500);
  assert.equal(WS.instances.length, 2, "a new connection is attempted without a close event");
  const ws2 = WS.last;
  assert.equal(ws2.url, "wss://resume.example.test/?v=10&encoding=json");
  hello(ws2); // 40 s interval: the first beat of ws2 is after the checks below
  assert.deepEqual(ws2.sent[0], { op: 6, d: { token: TOKEN, session_id: "sess-1", seq: 5 } });
  ws2.serverSend({ op: 0, s: 6, t: "RESUMED", d: {} });
  // A late close event and late messages from the old socket change nothing.
  ws.emit("close", { code: 1006 });
  ws.serverSend({ op: 7, d: null });
  ws.serverSend({ op: 0, s: 99, t: "MESSAGE_CREATE", d: { id: "1" } });
  await clock.advance(15_000); // longer than any reconnect delay a late close could schedule
  assert.equal(WS.instances.length, 2, "no second reconnect");
  assert.equal(ws2.closed, null);
  assert.equal(session.session.seq, 6);
  assert.equal(session.status.state, "ready");
  session.stop();
});

test("op 7 and op 9 reconnect without waiting for the old socket's close event", async () => {
  const { clock, WS, session } = setup({ closeHandshake: false });
  session.start();
  await flush();
  const ws = WS.last;
  hello(ws);
  ready(ws, 3);
  ws.serverSend({ op: 7, d: null });
  assert.ok(ws.closed);
  await clock.advance(1000);
  assert.equal(WS.instances.length, 2);
  const ws2 = WS.last;
  assert.ok(ws2.url.startsWith("wss://resume.example.test"));
  hello(ws2);
  assert.equal(ws2.sent[0].op, 6);
  ws2.serverSend({ op: 9, d: true });
  assert.ok(ws2.closed);
  await clock.advance(5000);
  assert.equal(WS.instances.length, 3);
  const ws3 = WS.last;
  hello(ws3);
  assert.equal(ws3.sent[0].op, 6);
  // Late close events from both old sockets: no further connection, ws3 stays.
  ws.emit("close", { code: 1006 });
  ws2.emit("close", { code: 4009 });
  await clock.advance(15_000); // before ws3's first heartbeat (20 s)
  assert.equal(WS.instances.length, 3);
  assert.equal(ws3.closed, null);
  assert.equal(session.session.sessionId, "sess-1");
  session.stop();
});

test("op 7 reconnect resumes; a resumable invalid session resumes too", async () => {
  const { clock, WS, session } = setup();
  session.start();
  await flush();
  const ws = WS.last;
  hello(ws);
  ready(ws, 3);
  ws.serverSend({ op: 7, d: null });
  await clock.advance(1000);
  const ws2 = WS.last;
  assert.equal(ws2.url.startsWith("wss://resume.example.test"), true);
  hello(ws2);
  assert.equal(ws2.sent[0].op, 6);
  ws2.serverSend({ op: 9, d: true });
  await clock.advance(5000);
  const ws3 = WS.last;
  assert.notEqual(ws3, ws2);
  hello(ws3);
  assert.equal(ws3.sent[0].op, 6);
  session.stop();
});

test("a non-resumable invalid session identifies again, at least 5 s after the last IDENTIFY", async () => {
  const { clock, WS, fetch, session } = setup();
  session.start();
  await flush();
  const ws = WS.last;
  hello(ws);
  ready(ws, 3);
  const identifiedAt = clock.now();
  ws.serverSend({ op: 9, d: false });
  await clock.advance(3000); // 1 + 0.5 * 4 s
  assert.equal(fetch.calls.filter((c) => c.url.endsWith("/gateway/bot")).length, 2);
  await clock.advance(2000);
  const ws2 = WS.last;
  assert.notEqual(ws2, ws);
  assert.ok(clock.now() - identifiedAt >= 5000);
  assert.equal(ws2.url.startsWith("wss://gateway.example.test"), true);
  hello(ws2);
  assert.equal(ws2.sent[0].op, 2);
  assert.equal(session.status.identifies, 2);
  session.stop();
});

test("close 4009 starts a new session; other closes resume", async () => {
  const { clock, WS, session } = setup();
  session.start();
  await flush();
  const ws = WS.last;
  hello(ws);
  ready(ws, 3);
  ws.serverClose(1006);
  await clock.advance(2000);
  const ws2 = WS.last;
  assert.ok(ws2.url.startsWith("wss://resume.example.test"));
  hello(ws2);
  assert.equal(ws2.sent[0].op, 6);
  ws2.serverClose(4009);
  await clock.advance(10_000);
  const ws3 = WS.last;
  assert.ok(ws3.url.startsWith("wss://gateway.example.test"));
  hello(ws3);
  assert.equal(ws3.sent[0].op, 2);
  session.stop();
});

for (const code of [4004, 4010, 4011, 4012, 4013, 4014]) {
  test(`close ${code} is fatal and does not reconnect`, async () => {
    const { clock, WS, fatals, session } = setup();
    session.start();
    await flush();
    const ws = WS.last;
    hello(ws);
    ws.serverClose(code);
    await clock.advance(120_000);
    assert.equal(WS.instances.length, 1);
    assert.equal(fatals.length, 1);
    assert.equal(fatals[0].code, code);
    assert.equal(session.status.state, "fatal");
  });
}

test("no identify is left: waits for reset_after", async () => {
  const { clock, WS, session } = setup({ remaining: 0 });
  session.start();
  await flush();
  assert.equal(WS.instances.length, 0);
  assert.equal(session.status.state, "waiting");
  await clock.advance(29_000);
  assert.equal(WS.instances.length, 0);
  session.stop();
});

test("a rejected token is fatal", async () => {
  const clock = createFakeTimers();
  const fatals = [];
  const session = createGatewaySession({ token: TOKEN, intents: 1, fetch: fakeDiscordFetch({ status: 401 }), WebSocket: fakeWebSocketClass(), log: createLogger({ write: () => {} }), timers: clock.timers, now: clock.now, onDispatch: () => {}, onFatal: (e) => fatals.push(e) });
  session.start();
  await flush();
  assert.equal(fatals.length, 1);
  assert.equal(String(fatals[0].message).includes(TOKEN), false);
});

test("no HELLO within 30 s of opening: the socket is closed and the session reconnects", async () => {
  const { clock, WS, session, logs } = setup();
  session.start();
  await flush();
  const ws = WS.last;
  await clock.advance(29_999);
  assert.equal(ws.closed, null);
  await clock.advance(1);
  assert.ok(ws.closed, "closed after 30 s without HELLO");
  assert.match(logs.text(), /sent no HELLO/);
  await clock.advance(5_000); // backoff
  assert.equal(WS.instances.length, 2);
  const ws2 = WS.last;
  hello(ws2);
  assert.equal(ws2.sent[0].op, 2);
  // With HELLO received, no timeout closes the socket later.
  await clock.advance(30_000);
  assert.equal(ws2.closed, null);
  assert.equal(WS.instances.length, 2);
  session.stop();
});

/** Refuses the sockets opened from now on to `origin`, as an unreachable host does; call it after each step. */
function refuseConnections(WS, origin) {
  let seen = WS.instances.length;
  return () => {
    for (; seen < WS.instances.length; seen++) if (WS.instances[seen].url.startsWith(origin)) WS.instances[seen].serverClose(1006);
  };
}

/** Advances in small steps, refusing the connections opened meanwhile. */
async function advanceRefusing(clock, refuse, ms, until = () => false) {
  for (let t = 0; t < ms && !until(); t += 500) {
    await clock.advance(500);
    if (!until()) refuse();
  }
}

test("an unreachable resume host is given up after 3 attempts: a new session through /gateway/bot", async () => {
  const { clock, WS, fetch, session, logs } = setup();
  session.start();
  await flush();
  hello(WS.last);
  ready(WS.last, 3);
  const refuse = refuseConnections(WS, "wss://resume.example.test");
  WS.last.serverClose(1006);
  await advanceRefusing(clock, refuse, 120_000, () => WS.last.url.startsWith("wss://gateway.example.test") && WS.instances.length > 1);
  assert.deepEqual(
    WS.instances.map((ws) => new URL(ws.url).host),
    ["gateway.example.test", "resume.example.test", "resume.example.test", "resume.example.test", "gateway.example.test"],
  );
  assert.equal(fetch.calls.filter((c) => c.url.endsWith("/gateway/bot")).length, 2);
  hello(WS.last);
  assert.equal(WS.last.sent[0].op, 2);
  ready(WS.last, 1);
  assert.equal(session.status.state, "ready");
  assert.match(logs.text(), /cannot be resumed/);
  session.stop();
});

test("a short network failure still resumes, and a successful resume resets the count", async () => {
  const { clock, WS, session } = setup();
  session.start();
  await flush();
  hello(WS.last);
  ready(WS.last, 3);
  for (let round = 0; round < 3; round++) {
    const from = WS.instances.length;
    WS.last.serverClose(1006);
    const refuse = refuseConnections(WS, "wss://");
    await advanceRefusing(clock, refuse, 60_000, () => WS.instances.length === from + 2); // one refused, one that works
    assert.ok(WS.last.url.startsWith("wss://resume.example.test"));
    hello(WS.last);
    assert.equal(WS.last.sent[0].op, 6, `round ${round}`);
    WS.last.serverSend({ op: 0, s: 4 + round, t: "RESUMED", d: {} });
  }
  assert.equal(session.status.identifies, 1);
  session.stop();
});

test("a long outage of the whole network keeps the session: it resumes once the network is back", async () => {
  const clock = createFakeTimers();
  const WS = fakeWebSocketClass();
  const online = fakeDiscordFetch();
  let down = false;
  const fetch = async (...args) => {
    if (down) throw new TypeError("fetch failed");
    return online(...args);
  };
  const session = createGatewaySession({ token: TOKEN, intents: 1, fetch, WebSocket: WS, log: createLogger({ write: () => {} }), timers: clock.timers, now: clock.now, random: () => 0.5, onDispatch: () => {} });
  session.start();
  await flush();
  hello(WS.last);
  ready(WS.last, 3);
  down = true;
  const refuse = refuseConnections(WS, "wss://");
  WS.last.serverClose(1006);
  await advanceRefusing(clock, refuse, 600_000);
  assert.ok(WS.instances.length > 4, "it kept trying");
  assert.equal(session.session.sessionId, "sess-1");
  down = false;
  const from = WS.instances.length;
  await advanceRefusing(clock, () => {}, 120_000, () => WS.instances.length > from);
  assert.ok(WS.last.url.startsWith("wss://resume.example.test"));
  hello(WS.last);
  assert.deepEqual(WS.last.sent[0], { op: 6, d: { token: TOKEN, session_id: "sess-1", seq: 3 } });
  session.stop();
});

test("with no identify left, an unreachable resume host does not cost the session", async () => {
  const limit = { remaining: 1000 };
  const clock = createFakeTimers();
  const WS = fakeWebSocketClass();
  const fetch = (...args) => fakeDiscordFetch(limit)(...args);
  const session = createGatewaySession({ token: TOKEN, intents: 1, fetch, WebSocket: WS, log: createLogger({ write: () => {} }), timers: clock.timers, now: clock.now, random: () => 0.5, onDispatch: () => {} });
  session.start();
  await flush();
  hello(WS.last);
  ready(WS.last, 3);
  limit.remaining = 0;
  const refuse = refuseConnections(WS, "wss://");
  WS.last.serverClose(1006);
  await advanceRefusing(clock, refuse, 300_000);
  assert.equal(session.session.sessionId, "sess-1");
  assert.ok(WS.instances.slice(1).every((ws) => ws.url.startsWith("wss://resume.example.test")));
  assert.equal(session.status.identifies, 1);
  session.stop();
});
