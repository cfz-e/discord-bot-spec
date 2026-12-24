// discord-bot-runtime-node: runs one discord-bot-spec v1 js-module bot in this process, acting as
// deployer, runtime and Gateway forwarder (js-module v1 §6 lifecycle, steps 1–6).
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { permissionsBitfield } from "../../../tools/index.mjs";
import { assembleConfig, generatedStore, validateConfig } from "./config.mjs";
import { createScheduler } from "./cron.mjs";
import { buildBody, createSigner, eventId, loadOrCreateSigningKey, rawMember, rawPublicKeyHex } from "./gateway/envelope.mjs";
import { createForwarder } from "./gateway/forwarder.mjs";
import { createOutbox } from "./gateway/outbox.mjs";
import { createGatewaySession, discordGet } from "./gateway/session.mjs";
import { createTracker, DEFAULT_TRACKING_BOUND } from "./gateway/tracking.mjs";
import { createBackground } from "./background.mjs";
import { GATEWAY_EVENTS_PATH, createHttpServer, matchRoute, requestPath } from "./http.mjs";
import { createLogger } from "./logger.mjs";
import { loadBotPackage } from "./package-loader.mjs";
import { createQueue } from "./queue.mjs";
import { applyMigrations, createSqlExecutor, openDatabase, scanStatements } from "./sql.mjs";
import { RuntimeError, defaultTimers, errorMessage, isSnowflake } from "./util.mjs";

export { RuntimeError, loadBotPackage, assembleConfig, validateConfig, generatedStore, createLogger };
export { createSqlExecutor, applyMigrations, openDatabase, scanStatements, createQueue, createScheduler };
export { matchRoute, requestPath, createHttpServer, createTracker, createOutbox, createForwarder, createGatewaySession };
export { eventId, buildBody, createSigner, rawMember, rawPublicKeyHex, loadOrCreateSigningKey };
export { parseCron, nextCronTime, cronMatches } from "./cron.mjs";
export { secretEnvName, collectAnnotations } from "./config.mjs";

const PRIVILEGED_INTENTS = { GUILD_MEMBERS: 1 << 1, GUILD_PRESENCES: 1 << 8, MESSAGE_CONTENT: 1 << 15 };
export const DATA_FILES = Object.freeze({ runtimeDb: "runtime.sqlite", botDb: "bot.sqlite", generated: "secrets/generated.json", signingKey: "secrets/gateway-signing-key.pem" });

/** The origin of a public URL (config-schema v1 §5 deployment.public_url), or throws. */
export function normalizePublicUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new RuntimeError(`public URL ${JSON.stringify(String(value))} is not a URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new RuntimeError("the public URL must be https:// (or http:// for local tests)");
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new RuntimeError("the public URL must be an origin only: no path, query, fragment or credentials (config-schema v1 §5)");
  }
  return url.origin;
}

function testVectorPublicKeys() {
  try {
    const file = fileURLToPath(new URL("../../../test-vectors/gateway-protocol/v1.json", import.meta.url));
    const v = JSON.parse(readFileSync(file, "utf8"));
    return [v.test_keys?.public_key_hex, v.test_keys?.wrong_public_key_hex].filter((k) => typeof k === "string");
  } catch {
    return [];
  }
}

/** A cancellable wait (js-module v1 §4 sleep): rejects with signal.reason on abort. */
/** js-module v1 §4.7: replaces the watched channels; resolves once they are stored. */
function gatewayWatchPort(tracker, max) {
  return async (channelIds) => {
    if (!Array.isArray(channelIds)) throw new RangeError("setWatchedChannels expects an array of channel ids");
    const ids = [];
    const seen = new Set();
    for (const id of channelIds) {
      if (!isSnowflake(id)) throw new RangeError("every watched channel id must be a snowflake string");
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    if (ids.length > max) throw new RangeError(`at most ${max} watched channels (requirements.gateway.watch.channels.max)`);
    tracker.setWatched(ids);
  };
}

function sleepPort(timers) {
  return (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const id = timers.setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, Math.max(0, Number(ms) || 0));
      const onAbort = () => {
        timers.clearTimeout(id);
        reject(signal.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
}

function readToken({ botToken, botTokenFile, env }) {
  if (typeof botToken === "string" && botToken.length > 0) return botToken;
  if (botTokenFile) {
    try {
      return readFileSync(botTokenFile, "utf8").trim() || undefined;
    } catch {
      throw new RuntimeError(`cannot read the bot token file ${botTokenFile}`);
    }
  }
  const v = env.DISCORD_BOT_TOKEN;
  return typeof v === "string" && v.length > 0 ? v.trim() : undefined;
}

/**
 * requirements v1 §2 obligation 2: refuse when a declared capability cannot be provided with the
 * declared guarantees. Returns error strings.
 */
export function capabilityErrors(requirements, { hasToken, limits }) {
  const errors = [];
  if (requirements.v !== 1 || requirements.kind !== "js-module") errors.push(`unsupported requirements v${requirements.v} kind ${requirements.kind} (this runtime implements v1 js-module)`);
  const q = requirements.queue;
  if (q) {
    if (q.maxPayloadBytes > limits.maxJobPayloadBytes) errors.push(`queue.maxPayloadBytes ${q.maxPayloadBytes} is above this runtime's limit ${limits.maxJobPayloadBytes}`);
    if (q.maxDelaySeconds > 86_400) errors.push("queue.maxDelaySeconds above 86400 is not supported");
  }
  const g = requirements.gateway;
  if (g) {
    if (g.protocol !== 1) errors.push(`gateway.protocol ${g.protocol} is not supported (only 1)`);
    if (!hasToken) errors.push("gateway is declared but no bot token is configured (set DISCORD_BOT_TOKEN or --bot-token-file)");
    for (const [kind, t] of Object.entries(g.tracking ?? {})) {
      if (t.days > limits.maxTrackingDays) errors.push(`gateway.tracking.${kind}.days ${t.days} is above this runtime's retention ${limits.maxTrackingDays}`);
    }
    if (g.watch && g.watch.channels.max > limits.maxWatchedChannels) errors.push(`gateway.watch.channels.max ${g.watch.channels.max} is above this runtime's limit ${limits.maxWatchedChannels}`);
  }
  // requirements v1 §9: this runtime runs one bot and has no broker (service protocol v1), so there
  // is no other bot to call and nobody to call this one.
  if (requirements.services) errors.push("services is declared but this runtime runs a single bot and has no service broker");
  // requirements v1 §10: not implemented yet in this runtime.
  if (requirements.timers) errors.push("timers is declared but this runtime does not implement timers yet");
  return errors;
}

/**
 * Starts the runtime. Options (all but packageDir, dataDir and publicUrl optional):
 *   packageDir, entry ("main" | "bundle"), config (object) | configFile, dataDir, publicUrl,
 *   port (8787), host ("127.0.0.1"), env (process.env), botToken | botTokenFile,
 *   fetch, botFetch, WebSocket, now, timers, random, logWrite, logLevel,
 *   jobConcurrency, maxQueuedJobs, maxBodyBytes, maxConnections, maxConcurrentRequests,
 *   maxTrackedEntries, maxOutboxEvents,
 *   gateway (true), http (true), check (false: validate and assemble only, start nothing),
 *   onFatal(err).
 * Resolves to a handle with close(); rejects with RuntimeError naming the failed rules.
 */
export async function startRuntime(options) {
  const given = Object.fromEntries(Object.entries(options ?? {}).filter(([, v]) => v !== undefined));
  const o = { port: 8787, host: "127.0.0.1", entry: "main", env: process.env, logLevel: "info", gateway: true, http: true, check: false, ...given };
  const now = o.now ?? (() => Date.now());
  const timers = o.timers ?? defaultTimers;
  const random = o.random ?? Math.random;
  const fetchImpl = o.fetch ?? globalThis.fetch;
  const log = createLogger({ write: o.logWrite, level: o.logLevel, now });
  const closers = [];
  let queue = null;
  const closeAll = async () => {
    // First of all: no new job while the other parts stop, which can take many seconds. The queue's
    // own closer then waits for the jobs already running.
    queue?.pause();
    while (closers.length > 0) {
      const fn = closers.pop();
      try {
        await fn();
      } catch (err) {
        log.warn("shutdown step failed", { error: errorMessage(err) });
      }
    }
  };

  try {
    if (!o.packageDir) throw new RuntimeError("packageDir is required");
    if (!o.dataDir) throw new RuntimeError("dataDir is required");
    if (!o.publicUrl) throw new RuntimeError("publicUrl is required (the origin the bot is served at)");
    const publicUrl = normalizePublicUrl(o.publicUrl);

    // 1. Read and validate the package without executing it.
    const bot = loadBotPackage(o.packageDir);
    const entryPath = bot.entryPath(o.entry);
    const { requirements, configSchema } = bot;
    const token = readToken({ botToken: o.botToken, botTokenFile: o.botTokenFile, env: o.env });
    if (token) log.addSecret(token);

    // 2. Capabilities.
    const limits = { maxJobPayloadBytes: 1024 * 1024, maxTrackingDays: 365, maxWatchedChannels: 1000 };
    const capErrors = capabilityErrors(requirements, { hasToken: Boolean(token), limits });
    if (capErrors.length > 0) throw new RuntimeError("cannot run this bot (requirements v1 §2)", capErrors);

    const dataDir = resolve(o.dataDir);
    mkdirSync(join(dataDir, "secrets"), { recursive: true, mode: 0o700 });
    try {
      chmodSync(dataDir, 0o700);
      chmodSync(join(dataDir, "secrets"), 0o700);
    } catch {
      // not supported on every file system; documented in the README
    }

    // 3. Platform-filled sources (config-schema v1 §5).
    let application = null;
    if (token) {
      application = await discordGet(fetchImpl, token, "/applications/@me", { timers });
      if (typeof application?.id !== "string") throw new RuntimeError("GET /applications/@me returned no application id");
    }
    const needsSigner = Boolean(requirements.gateway) || JSON.stringify(configSchema).includes('"gateway.public_keys"');
    const signer = needsSigner ? loadOrCreateSigningKey(join(dataDir, DATA_FILES.signingKey), { forbiddenPublicKeys: testVectorPublicKeys() }) : null;
    const callback = requirements.http.routes.find((r) => r.role === "discord-oauth-callback");
    const sources = {
      "discord.application.id": application?.id,
      "discord.application.verify_key": typeof application?.verify_key === "string" ? application.verify_key : undefined,
      "discord.bot_token": token,
      "discord.oauth.redirect_uri": callback ? `${publicUrl}${callback.path}` : undefined,
      "deployment.public_url": publicUrl,
      "gateway.public_keys": signer ? [signer.publicKeyHex] : undefined,
    };

    let operatorConfig = o.config;
    if (operatorConfig === undefined && o.configFile) {
      try {
        operatorConfig = JSON.parse(readFileSync(o.configFile, "utf8"));
      } catch (err) {
        // The file may hold secrets: report only the parse error position, not its content.
        throw new RuntimeError(`cannot read the configuration file ${o.configFile}: ${err instanceof SyntaxError ? "not valid JSON" : err.code ?? "error"}`);
      }
    }
    const assembled = assembleConfig({ schema: configSchema, operatorConfig: operatorConfig ?? {}, env: o.env, sources, store: generatedStore(join(dataDir, DATA_FILES.generated)) });
    for (const s of assembled.secretValues) log.addSecret(s);
    for (const ptr of assembled.generatedNow) log.info("generated a value", { field: ptr });
    validateConfig(configSchema, assembled.config, assembled.annotations);

    if (o.check) {
      log.info("check passed: the package, the configuration and the capabilities are valid");
      return { check: true, requirements, close: async () => {} };
    }

    // 4. Databases and migrations (requirements v1 §4 rule 6: before the code starts).
    const runtimeDb = openDatabase(join(dataDir, DATA_FILES.runtimeDb), { synchronous: "FULL", secureDelete: true });
    closers.push(() => runtimeDb.close());
    let sql;
    if (requirements.sql) {
      const botDb = openDatabase(join(dataDir, DATA_FILES.botDb));
      closers.push(() => botDb.close());
      const result = applyMigrations(botDb, { migrations: bot.migrations, releaseId: bot.releaseId, now });
      if (result.applied.length > 0) log.info("migrations applied", { names: result.applied });
      if (result.rollback) log.warn("running a release one back from the database schema (requirements v1 §4 rule 7)");
      sql = createSqlExecutor(botDb);
    }

    // 5. Ports and createApp.
    // js-module v1 §3.3: background work from `ctx.waitUntil`. Closed after the HTTP server, queue and forwarder
    // stop (closers run in reverse) and before the databases close, so it can still finish its writes.
    const background = createBackground({ log, timers, graceMs: o.backgroundGraceMs });
    closers.push(() => background.drain());
    let app = null;
    queue = requirements.queue
      ? createQueue({ db: runtimeDb, queue: requirements.queue, handleJob: (job) => app.handleJob(job), log, now, timers, random, options: { concurrency: o.jobConcurrency ?? 4, maxQueued: o.maxQueuedJobs ?? 100_000 } })
      : null;
    const botFetch = o.botFetch ?? fetchImpl;
    const ports = {
      now: () => now(),
      logger: log.port(),
      // js-module v1 §4.3: the global fetch semantics, no added timeout.
      fetch: (input, init) => botFetch(input, init),
      sleep: sleepPort(timers),
    };
    if (sql) ports.sql = sql;
    if (queue) ports.enqueue = (job, opts) => queue.enqueue(job, opts);
    // Tracked state (gateway filter rules v1 §5) before createApp: the gateway port writes to it.
    const tracker = requirements.gateway
      ? createTracker({ db: runtimeDb, tracking: requirements.gateway.tracking ?? {}, watch: requirements.gateway.watch ?? null, log, now, timers, maxEntries: o.maxTrackedEntries ?? DEFAULT_TRACKING_BOUND })
      : null;
    if (tracker) closers.push(() => tracker.flush());
    if (requirements.gateway?.watch) ports.gateway = Object.freeze({ setWatchedChannels: gatewayWatchPort(tracker, requirements.gateway.watch.channels.max) });
    Object.freeze(ports);

    let mod;
    try {
      mod = await import(pathToFileURL(entryPath).href);
    } catch (err) {
      if (err instanceof RuntimeError) throw err;
      throw new RuntimeError(`cannot import the bot module: ${log.mask(errorMessage(err))}`);
    }
    if (typeof mod.createApp !== "function") throw new RuntimeError("the bot module does not export createApp (js-module v1 §3)");
    try {
      app = mod.createApp(assembled.config, ports);
    } catch (err) {
      // js-module v1 §3.1: a failed start; the message is masked in case it quotes a value.
      throw new RuntimeError(`createApp threw: ${log.mask(errorMessage(err))}`);
    }
    if (app === null || typeof app !== "object" || typeof app.then === "function") throw new RuntimeError("createApp must return the app object synchronously (js-module v1 §3.1)");
    if (typeof app.fetch !== "function") throw new RuntimeError("the app has no fetch method (js-module v1 §3)");
    if (requirements.queue && typeof app.handleJob !== "function") throw new RuntimeError("requirements.queue is declared but the app has no handleJob (js-module v1 §3.2)");
    if (requirements.schedule && typeof app.handleScheduled !== "function") throw new RuntimeError("requirements.schedule is declared but the app has no handleScheduled (js-module v1 §3.2)");

    // 6. Route traffic.
    if (queue) {
      queue.start();
      closers.push(() => queue.stop());
    }
    let scheduler = null;
    if (requirements.schedule) {
      scheduler = createScheduler({ cron: requirements.schedule.cron, handler: () => app.handleScheduled(), log, now, timers });
      scheduler.start();
      closers.push(() => scheduler.stop());
    }

    let server = null;
    let address = null;
    if (o.http) {
      server = createHttpServer({ routes: requirements.http.routes, publicUrl, getApp: () => app, log, background, maxBodyBytes: o.maxBodyBytes ?? 1024 * 1024, maxConnections: o.maxConnections, maxConcurrentRequests: o.maxConcurrentRequests });
      await new Promise((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(o.port, o.host, () => {
          server.off("error", rejectListen);
          resolveListen();
        });
      });
      address = server.address();
      closers.push(
        () =>
          new Promise((r) => {
            server.close(() => r());
            server.closeIdleConnections();
            const t = setTimeout(() => {
              server.closeAllConnections();
              r();
            }, 5_000);
            t.unref();
          }),
      );
      log.info("listening", { host: address.address, port: address.port, publicUrl });
    }

    let outbox = null;
    let session = null;
    let forwarder = null;
    let fatalHandled = false;
    const handle = {
      app,
      config: undefined, // never exposed: it holds secrets
      requirements,
      publicUrl,
      address,
      get url() {
        return address ? `http://${address.family === "IPv6" ? `[${address.address}]` : address.address}:${address.port}` : null;
      },
      queue,
      scheduler,
      signer: signer ? { publicKeyHex: signer.publicKeyHex } : null,
      async close() {
        await closeAll();
      },
    };
    const fatal = (err) => {
      if (fatalHandled) return;
      fatalHandled = true;
      log.error("fatal error, stopping", { error: errorMessage(err) });
      if (o.onFatal) o.onFatal(err);
      else handle.close();
    };

    if (requirements.gateway) {
      const g = requirements.gateway;
      // Delivered in-process: a private channel to the gateway-events route (requirements v1 §3).
      outbox = createOutbox({
        db: runtimeDb,
        signer,
        log,
        now,
        timers,
        maxEvents: o.maxOutboxEvents ?? 10_000,
        deliver: ({ body, headers, signal }) => app.fetch(new Request(`${publicUrl}${GATEWAY_EVENTS_PATH}`, { method: "POST", headers, body, signal }), background.context()),
      });
      outbox.start();
      closers.push(() => outbox.stop());
      forwarder = createForwarder({ gateway: g, tracker, outbox, appId: application.id, log, now, timers, maxHeldEvents: o.maxOutboxEvents ?? 10_000, onFatal: fatal });
      closers.push(() => forwarder.stop());
      const prune = timers.setInterval(() => tracker.prune(), 3600_000);
      tracker.prune();
      closers.push(() => timers.clearInterval(prune));
      const privileged = Object.entries(PRIVILEGED_INTENTS).filter(([, bit]) => (g.intents & bit) !== 0).map(([name]) => name);
      if (privileged.length > 0) log.info("the bot requests privileged intents; enable them for the application in the Discord Developer Portal", { intents: privileged });
      if (o.gateway) {
        session = createGatewaySession({ token, intents: g.intents, fetch: fetchImpl, WebSocket: o.WebSocket ?? globalThis.WebSocket, log, timers, now, random, onDispatch: forwarder.onDispatch, onFatal: fatal });
        session.start();
        closers.push(() => session.stop());
      }
    }
    Object.assign(handle, { tracker, outbox, session, forwarder });

    // Information for the operator (requirements v1 §3 roles, §8 install).
    const interactions = requirements.http.routes.find((r) => r.role === "discord-interactions");
    if (interactions) {
      log.info("set the application's Interactions Endpoint URL; Discord must reach it over public HTTPS", { url: `${publicUrl}${interactions.path}` });
      if (!publicUrl.startsWith("https://")) log.warn("the public URL is not https://; Discord cannot deliver interactions to it");
    }
    if (callback) log.info("register this OAuth2 redirect for the application", { url: `${publicUrl}${callback.path}` });
    if (application) {
      for (const [context, install] of Object.entries(requirements.discord?.install ?? {})) {
        const params = new URLSearchParams({ client_id: application.id, scope: install.scopes.join(" "), integration_type: context === "user" ? "1" : "0" });
        if (install.scopes.includes("bot")) params.set("permissions", permissionsBitfield(install.permissions ?? []));
        log.info("install link", { context, url: `https://discord.com/oauth2/authorize?${params}`, permissions: install.permissions ?? [] });
        if ((install.permissions ?? []).includes("ADMINISTRATOR")) log.warn("the bot requests ADMINISTRATOR");
      }
    }
    log.info("bot started", { version: requirements.version, entry: o.entry });
    return handle;
  } catch (err) {
    await closeAll();
    if (err instanceof RuntimeError) throw err;
    throw new RuntimeError(log.mask(errorMessage(err)));
  }
}
