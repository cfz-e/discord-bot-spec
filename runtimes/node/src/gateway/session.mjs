// One Discord Gateway session for the bot's token (requirements v1 §7: one session, exactly the
// declared intents). Discord's Gateway documentation is authoritative:
// https://discord.com/developers/docs/events/gateway (unverified against a live Gateway here; the
// tests use a fake).
//
// - GET /gateway/bot for the URL and session_start_limit; waits when no identify is left, and keeps
//   IDENTIFY calls at least 5 s apart (max_concurrency 1, a single shard).
// - HELLO -> heartbeat every heartbeat_interval, the first one after interval * jitter; a missing
//   ACK before the next beat means a zombie connection: reconnect and RESUME.
// - Whenever this client gives up on a socket (zombie, op 7, op 9, no or bad HELLO) it closes it
//   and reconnects at once, without waiting for a close event: a peer that stopped answering may
//   never complete the closing handshake. A late close event from that socket is ignored.
// - No HELLO (op 10) within 30 s of opening the socket: close it and reconnect with backoff.
// - op 1 heartbeat request, op 7 reconnect (resume), op 9 invalid session (resume if d is true,
//   else identify anew after 1–5 s), op 11 ACK.
// - Close codes 4004, 4010, 4011, 4012, 4013, 4014 are fatal (no reconnect); 4007 and 4009 need a
//   new session; anything else resumes when a session exists.
// - After MAX_RESUME_ATTEMPTS consecutive connections to the resume URL that brought no dispatch, the
//   resume host is taken as unreachable: GET /gateway/bot is asked at once, and only when it answers
//   is the session given up for a new one. When it fails too, the network is the problem: the session
//   is kept and the resume URL is tried again after the backoff.
// - The token is sent only in IDENTIFY / RESUME and in the Authorization header; no payload is
//   ever logged.
import { defaultTimers, delay, errorMessage } from "../util.mjs";

export const API_BASE = "https://discord.com/api/v10";
export const USER_AGENT = "DiscordBot (discord-bot-runtime-node, 0.0.0)";
export const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const NEW_SESSION_CLOSE_CODES = new Set([4007, 4009]);
const IDENTIFY_SPACING_MS = 5_000;
export const HELLO_TIMEOUT_MS = 30_000;
export const MAX_RESUME_ATTEMPTS = 3;
// Close codes this client uses itself (3000–4999 are application codes; not 1000/1001, which
// would end the session on Discord's side).
const CLOSE_RECONNECT = 4900;

export class DiscordApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "DiscordApiError";
    this.status = status;
  }
}

/** GET a Discord REST endpoint with the bot token (never placed in the URL or in errors). */
export async function discordGet(fetchImpl, token, path, { timers = defaultTimers, tries = 3 } = {}) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetchImpl(`${API_BASE}${path}`, {
        headers: { authorization: `Bot ${token}`, "user-agent": USER_AGENT, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      if (attempt >= tries) throw new DiscordApiError(`GET ${path} failed: ${errorMessage(err)}`, 0);
      await delay(timers, 1000 * attempt);
      continue;
    }
    if (res.status === 401) throw new DiscordApiError(`Discord rejected the bot token (GET ${path}: 401)`, 401);
    if ((res.status === 429 || res.status >= 500) && attempt < tries) {
      let wait = 1000 * attempt;
      if (res.status === 429) {
        const body = await res.json().catch(() => ({}));
        if (typeof body?.retry_after === "number") wait = Math.min(60_000, Math.ceil(body.retry_after * 1000));
      } else await res.body?.cancel().catch(() => {});
      await delay(timers, wait);
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new DiscordApiError(`GET ${path} failed: ${res.status}`, res.status);
    }
    return res.json();
  }
}

export function createGatewaySession({ token, intents, fetch: fetchImpl = globalThis.fetch, WebSocket: WebSocketImpl = globalThis.WebSocket, log, timers = defaultTimers, now = () => Date.now(), random = Math.random, onDispatch, onFatal = () => {} }) {
  let ws = null;
  let stopped = true;
  let seq = null;
  let sessionId = null;
  let resumeUrl = null;
  let gatewayUrl = null;
  let resuming = false;
  let heartbeatTimer = null;
  let firstBeatTimer = null;
  let reconnectTimer = null;
  let helloTimer = null;
  const handledClose = new WeakSet(); // sockets whose end was already handled
  let ackPending = false;
  let lastIdentifyAt = -Infinity;
  let failures = 0;
  let resumeAttempts = 0; // connections to the resume URL since the last dispatch
  let connecting = false;
  const status = { state: "stopped", identifies: 0, resumes: 0, lastClose: null };

  const send = (socket, payload) => {
    try {
      socket.send(JSON.stringify(payload));
    } catch (err) {
      log.warn("gateway send failed", { error: errorMessage(err) });
    }
  };

  function clearHello() {
    if (helloTimer !== null) timers.clearTimeout(helloTimer);
    helloTimer = null;
  }

  function clearHeartbeat() {
    if (firstBeatTimer !== null) timers.clearTimeout(firstBeatTimer);
    if (heartbeatTimer !== null) timers.clearInterval(heartbeatTimer);
    firstBeatTimer = null;
    heartbeatTimer = null;
  }

  function beat(socket) {
    if (socket !== ws) return;
    if (ackPending) {
      // No ACK since the last heartbeat: zombie connection (Discord docs: reconnect and resume).
      log.warn("gateway heartbeat not acknowledged, reconnecting");
      return void abandonSocket(socket, "heartbeat timeout", random() * 1000);
    }
    ackPending = true;
    send(socket, { op: 1, d: seq });
  }

  function closeSocket(socket, code, reason) {
    clearHeartbeat();
    try {
      socket.close(code, reason);
    } catch {
      // already closed
    }
  }

  /**
   * Gives up on `socket` without waiting for its close event, which a zombie peer may never send
   * (the closing handshake needs the peer's answer). The session state (session id, seq, resume
   * URL) is kept, so the next connection RESUMEs when it can. A close event the old socket fires
   * later is ignored (handledClose), as are its messages and heartbeat timers (socket !== ws).
   */
  function abandonSocket(socket, reason, ms) {
    if (socket === ws) {
      clearHello();
      ws = null;
    }
    handledClose.add(socket);
    closeSocket(socket, CLOSE_RECONNECT, reason);
    scheduleReconnect(ms);
  }

  function canResume() {
    return sessionId !== null && resumeUrl !== null && seq !== null;
  }

  function clearSession() {
    sessionId = null;
    resumeUrl = null;
    seq = null;
    resumeAttempts = 0;
  }

  /** The resume URL failed often enough to ask /gateway/bot whether to start a new session. */
  const resumeExhausted = () => canResume() && resumeAttempts >= MAX_RESUME_ATTEMPTS;

  function scheduleReconnect(ms) {
    if (stopped || reconnectTimer !== null) return;
    status.state = "waiting";
    reconnectTimer = timers.setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, ms);
  }

  const backoff = () => Math.min(60_000, 1000 * 2 ** Math.min(failures, 6)) * (0.5 + random() * 0.5);

  // Asking /gateway/bot right after the last failed resume (not a backoff later) tells a dead resume
  // host from a network that was down and may be back by then.
  const retryDelay = () => (resumeExhausted() ? random() * 1000 : backoff());

  async function connect() {
    if (stopped || connecting) return;
    connecting = true;
    try {
      const giveUpSession = resumeExhausted();
      resuming = canResume() && !giveUpSession;
      let url;
      if (resuming) {
        resumeAttempts++;
        url = resumeUrl;
      } else {
        // Until /gateway/bot has answered, one more resume is due if this fails.
        if (giveUpSession) resumeAttempts = MAX_RESUME_ATTEMPTS - 1;
        status.state = "fetching gateway";
        // One try when it decides about a session: retrying could outlast the outage it is to detect.
        const info = await discordGet(fetchImpl, token, "/gateway/bot", { timers, tries: giveUpSession ? 1 : 3 });
        if (stopped) return;
        const limit = info.session_start_limit ?? {};
        if (typeof limit.remaining === "number" && limit.remaining <= 0) {
          const wait = Math.max(1000, Number(limit.reset_after) || 60_000);
          connecting = false;
          if (giveUpSession) {
            // No new session can be started now: keep the old one and go on trying to resume it.
            log.warn("gateway identify limit reached, trying to resume again");
            failures++;
            return void scheduleReconnect(backoff());
          }
          log.warn("gateway identify limit reached, waiting", { seconds: Math.ceil(wait / 1000) });
          return void scheduleReconnect(wait);
        }
        if (typeof info.url !== "string" || !/^wss:\/\//.test(info.url)) throw new Error("GET /gateway/bot returned no wss URL");
        if (giveUpSession) {
          log.warn("gateway session cannot be resumed, starting a new one", { attempts: MAX_RESUME_ATTEMPTS });
          clearSession();
        }
        gatewayUrl = info.url;
        url = gatewayUrl;
        const wait = lastIdentifyAt + IDENTIFY_SPACING_MS - now();
        if (wait > 0) await delay(timers, wait);
        if (stopped) return;
      }
      status.state = "connecting";
      const socket = new WebSocketImpl(`${url.replace(/\/+$/, "")}/?v=10&encoding=json`);
      ws = socket;
      ackPending = false;
      clearHello();
      helloTimer = timers.setTimeout(() => {
        helloTimer = null;
        if (socket !== ws || stopped) return;
        log.warn("gateway sent no HELLO, reconnecting", { seconds: HELLO_TIMEOUT_MS / 1000 });
        failures++;
        abandonSocket(socket, "no hello", retryDelay());
      }, HELLO_TIMEOUT_MS);
      socket.addEventListener("message", (ev) => onMessage(socket, ev.data));
      socket.addEventListener("close", (ev) => onClose(socket, ev.code));
      socket.addEventListener("error", () => {});
    } catch (err) {
      if (err instanceof DiscordApiError && err.status === 401) {
        status.state = "fatal";
        log.error("gateway: the bot token was rejected");
        stopped = true;
        onFatal(err);
        return;
      }
      failures++;
      log.warn("gateway connect failed", { error: errorMessage(err) });
      scheduleReconnect(retryDelay());
    } finally {
      connecting = false;
    }
  }

  function onMessage(socket, data) {
    if (socket !== ws || typeof data !== "string") return;
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (msg === null || typeof msg !== "object") return;
    switch (msg.op) {
      case 10: {
        clearHello();
        const interval = Number(msg.d?.heartbeat_interval);
        if (!(interval > 0)) {
          failures++;
          return void abandonSocket(socket, "bad hello", retryDelay());
        }
        clearHeartbeat();
        firstBeatTimer = timers.setTimeout(() => {
          firstBeatTimer = null;
          beat(socket);
          heartbeatTimer = timers.setInterval(() => beat(socket), interval);
        }, interval * random());
        if (resuming && canResume()) {
          status.resumes++;
          send(socket, { op: 6, d: { token, session_id: sessionId, seq } });
        } else {
          resuming = false;
          lastIdentifyAt = now();
          status.identifies++;
          send(socket, { op: 2, d: { token, intents, properties: { os: process.platform, browser: "discord-bot-runtime-node", device: "discord-bot-runtime-node" } } });
        }
        return;
      }
      case 11:
        ackPending = false;
        return;
      case 1:
        send(socket, { op: 1, d: seq });
        return;
      case 7:
        log.info("gateway asked to reconnect");
        return void abandonSocket(socket, "reconnect requested", random() * 1000);
      case 9:
        if (msg.d !== true) clearSession();
        log.info("gateway session invalidated", { resumable: msg.d === true });
        // Discord docs: wait a random 1–5 s before identifying again.
        return void abandonSocket(socket, "invalid session", 1000 + random() * 4000);
      case 0: {
        resumeAttempts = 0;
        if (typeof msg.s === "number") seq = msg.s;
        if (msg.t === "READY" && msg.d) {
          sessionId = typeof msg.d.session_id === "string" ? msg.d.session_id : null;
          resumeUrl = typeof msg.d.resume_gateway_url === "string" && /^wss:\/\//.test(msg.d.resume_gateway_url) ? msg.d.resume_gateway_url : null;
          failures = 0;
          status.state = "ready";
        } else if (msg.t === "RESUMED") {
          failures = 0;
          status.state = "ready";
        }
        try {
          onDispatch({ t: msg.t, s: typeof msg.s === "number" ? msg.s : null, d: msg.d, raw: data });
        } catch (err) {
          log.error("gateway dispatch handler failed", { type: msg.t, error: errorMessage(err) });
        }
        return;
      }
      default:
    }
  }

  function onClose(socket, code) {
    if (handledClose.has(socket)) return;
    handledClose.add(socket);
    if (socket !== ws && ws !== null) return;
    clearHello();
    ws = null;
    clearHeartbeat();
    status.lastClose = code;
    if (stopped) return;
    if (FATAL_CLOSE_CODES.has(code)) {
      status.state = "fatal";
      stopped = true;
      log.error("gateway closed with a fatal code", { code });
      onFatal(Object.assign(new Error(`Discord Gateway closed the connection with code ${code}`), { code }));
      return;
    }
    if (NEW_SESSION_CLOSE_CODES.has(code)) clearSession();
    if (code === CLOSE_RECONNECT) return void scheduleReconnect(random() * 1000);
    failures++;
    scheduleReconnect(retryDelay());
  }

  return {
    status,
    start() {
      if (!stopped) return;
      stopped = false;
      connect();
    },
    stop() {
      stopped = true;
      status.state = "stopped";
      if (reconnectTimer !== null) timers.clearTimeout(reconnectTimer);
      reconnectTimer = null;
      clearHello();
      if (ws) {
        handledClose.add(ws);
        closeSocket(ws, 1000, "shutdown");
      }
      ws = null;
    },
    /** For tests and status: the current session (no token). */
    get session() {
      return { sessionId, seq, resumeUrl, gatewayUrl };
    },
  };
}
