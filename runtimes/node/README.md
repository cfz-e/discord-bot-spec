# discord-bot-runtime-node

> **Status: Draft, private.** Implements the v1 Drafts of this repository; it changes with them. Behaviour against the real Discord Gateway and REST API is **untested** (the tests use fakes only).

Runs one [discord-bot-spec](../../README.md) v1 bot (`"kind": "js-module"`) on a single machine, in one Node.js process. The process is the **deployer**, the **runtime** and the Gateway **forwarder** at once:

- reads and checks the bot package without running it, refusing it with the failing rule;
- assembles the bot's configuration (operator values, secrets, generated values, platform-filled values) and validates it against the bot's `config.schema.json`;
- provides the ports of [js-module v1](../../spec/js-module/v1.md) §4: SQL on SQLite, a durable job queue, `now`, `logger`, `fetch`, `sleep` and `gateway` (not the optional `renderPage`, §4.4);
- applies migrations, calls `handleScheduled()` on the declared cron, serves the declared HTTP routes;
- keeps the Discord Gateway session, applies the bot's [filter rules](../../spec/gateway-filter/v1.md) with the tracked state, and delivers signed [gateway protocol v1](../../spec/gateway-protocol/v1.md) events to the bot in-process.

The bot stays Web-standard only; everything environment-specific is here. No cloud service is involved.

## Requirements

- Node.js **22.16 or later in the 22 line, or 24 or later** (`^22.16.0 || >=24.0.0`: `node:sqlite` without a flag and with `DatabaseSync.prototype.isTransaction`, which the migration runner needs, global `WebSocket` and `fetch`). On an older Node.js the runtime refuses to open its databases. Node may print an `ExperimentalWarning` for `node:sqlite`; it is harmless.
- This runtime lives in the specification repository and imports the repository's own `tools/` and `test-vectors/` with relative module paths (`../../tools/index.mjs`); it has no package dependency on the specification. Run it from a checkout of this repository, not as a separately packed package.
- Third-party packages: `ajv` and `@marcbachmann/cel-js`, listed in `package.json` with the same versions as the repository root. Node resolves the packages imported by `tools/` from the repository root's `node_modules`, so **run `npm install` in the repository root** as well as here.

## Usage

```sh
DISCORD_BOT_TOKEN=... \
BOT_SECRET_DISCORD__OAUTH_CLIENT_SECRET=... \
discord-bot-runtime ./node_modules/my-bot \
  --config ./config.json \
  --data ./data \
  --public-url https://bot.example.test \
  --port 8787
```

| Option | Meaning |
|---|---|
| `<bot-package-dir>` | The bot package directory (an installed package, or an unpacked `npm pack` tarball) |
| `--config <file>` | Operator configuration: a JSON object with the bot's configuration fields. Do not put platform-filled fields in it |
| `--data <dir>` | Data directory (required). Keep it; it holds the database and the generated secrets |
| `--public-url <url>` | The origin the bot is served at, without path (required). The `Request` URLs the bot sees use it, and it fills `deployment.public_url` |
| `--port`, `--host` | Listen address (default `127.0.0.1:8787`). Put a TLS-terminating reverse proxy or tunnel in front for a public URL |
| `--entry main\|bundle` | Import `exports["."]` (default; dependencies must be installed) or `exports["./bundle"]` |
| `--bot-token-file <file>` | Read the bot token from a file instead of `DISCORD_BOT_TOKEN` |
| `--log-level` | `debug`, `info` (default), `warn`, `error` |
| `--job-concurrency <n>` | Jobs delivered at the same time (default 4) |
| `--max-body-bytes <n>` | Largest request body (default 1 MiB; larger requests get 413) |
| `--max-connections <n>` | Open HTTP connections at most (default 1024); further connections are refused |
| `--max-concurrent-requests <n>` | Requests being handled by the bot at once (default 256); more get `503` with `Retry-After: 1` |
| `--no-gateway` | Do not connect to the Gateway |
| `--check` | Check the package, the configuration and the capabilities, then exit (contacts Discord once to fill application values) |

A bot that depends on this package can offer `npm start` with a script such as `"start": "discord-bot-runtime . --config config.json --data data --public-url https://bot.example.test"`.

SIGINT / SIGTERM stop the process gracefully: the queue takes no new jobs, the Gateway session closes, the HTTP server stops accepting requests, running jobs and deliveries get a few seconds to finish, then the databases close. A second signal exits at once.

### Library

```js
import { startRuntime } from "discord-bot-runtime-node";

const runtime = await startRuntime({
  packageDir: "./node_modules/my-bot",
  configFile: "./config.json", // or config: { ... }
  dataDir: "./data",
  publicUrl: "https://bot.example.test",
  port: 8787,
});
// ...
await runtime.close();
```

Options for tests and embedding: `env` (instead of `process.env`), `botToken`, `fetch` (Discord REST calls and the bot's `fetch` port), `botFetch` (only the port), `WebSocket`, `now`, `timers`, `random`, `logWrite(line)`, `logLevel`, `gateway: false`, `http: false`, `check: true`, `onFatal(err)`, `backgroundGraceMs` (how long `close()` waits for `ctx.waitUntil` work, default 30000), and the limits below. `startRuntime` rejects with a `RuntimeError` whose `errors` list every failed rule. The building blocks (`loadBotPackage`, `assembleConfig`, `createSqlExecutor`, `applyMigrations`, `createQueue`, `createScheduler`, `createHttpServer`, `createGatewaySession`, `createTracker`, `createOutbox`, `createForwarder`, …) are exported too.

## Configuration

The final configuration is assembled in this order and then validated against the bot's schema ([config-schema v1](../../spec/config-schema/v1.md) §6). Validation errors inside a secret show only the location and the failed keyword.

1. **Operator file** (`--config`). Defaults are not copied in; the bot applies its own.
2. **Platform-filled** fields (§5), never taken from the operator:

   | Source | Filled with |
   |---|---|
   | `discord.application.id`, `discord.application.verify_key` | `GET /applications/@me` with the bot token, at every start |
   | `discord.bot_token` | The bot token |
   | `discord.oauth.redirect_uri` | `<public URL><path of the discord-oauth-callback route>` (register it in the Developer Portal yourself) |
   | `deployment.public_url` | `--public-url` |
   | `gateway.public_keys` | `[<this runtime's signing public key>]` |

   A field the runtime cannot fill (for example without a token) is an ordinary field the operator may set.
3. **Secrets from the environment.** Every `x-secret` field reached through `properties` only can be given as `BOT_SECRET_<PATH>`: each property name in upper snake case, joined with `__`. `{ "discord": { "oauthClientSecret": … } }` is `BOT_SECRET_DISCORD__OAUTH_CLIENT_SECRET`, `apiKey` is `BOT_SECRET_API_KEY`. A field whose schema `type` is not `"string"` takes JSON. Setting a secret both in the file and in the environment is an error. Secrets inside arrays or maps (`items`, `additionalProperties`) can only come from the file.
4. **Generated values** (`x-generate`, §4): generated once with `crypto.randomBytes` and stored in `<data>/secrets/generated.json` (mode 0600), reused on every later start. An operator value replaces generation. When a generated field moved or was renamed (the store holds a value no field uses any more and a new field has none), the runtime refuses to generate and asks you to move the value in that file.

The bot token comes from `DISCORD_BOT_TOKEN` or `--bot-token-file` only. Secrets are never written anywhere but the files named here, and every secret value is masked as `[REDACTED]` in all log output, the bot's included: however short it is, and numeric secrets as their decimal text (only empty or whitespace-only values and the `version` numbers of `versioned-key-32` values are not masked). On POSIX systems an existing `secrets/generated.json` or signing key whose mode is wider than 0600 is refused at start (`chmod 600` it).

## What is implemented

| Area | Behaviour |
|---|---|
| Package (js-module v1 §2) | `exports` read from `package.json`; `requirements.json` / `config.schema.json` validated with this repository's `tools/` (schemas, deployer checks, migration checksums) before any bot code runs; paths and symlinks may not leave the package; the module to import must be there (also with `--check`); `exports["."]` resolved with the `node`, `import`, `default` conditions |
| Capabilities (requirements v1 §2) | Refuses when the Gateway is declared without a token, or a declared limit exceeds the runtime's (payload 1 MiB, tracking 365 days, 1000 watched channels) |
| `sql` (js-module v1 §4.1) | `<data>/bot.sqlite`, foreign keys on, WAL. `execute` returns rows and `changes`; `batch` is one transaction. One statement per call, where SQLite itself says the statement ends (`StatementSync.sourceSQL`), so text after it (for example after a trigger named `begin`) is refused, never dropped; `ATTACH`, `DETACH`, `PRAGMA`, `VACUUM` and transaction statements are refused, also after `EXPLAIN`. Parameters `null`, number, string, `Uint8Array` |
| Migrations (requirements v1 §4) | Rules 1–8: append-only list, each file in its own transaction together with its record, checksum checks before applying and against the recorded ones, rollback only one release back. Each file runs statement by statement at SQLite's own boundaries, and each statement's first keyword is checked: transaction statements, `ATTACH`, `DETACH`, `VACUUM` and `PRAGMA` are refused (requirements v1 §4 rule 1 names only transaction statements; `PRAGMA` is refused because it would change the connection's protective settings). After the migrations the connection must have no attached database, and `foreign_keys = ON`, `trusted_schema = OFF` and the other settings are applied again. A release is identified by the SHA-256 of its `requirements.json`. Records: tables `__runtime_migrations`, `__runtime_deployments` in the bot database |
| Queue (requirements v1 §5, js-module v1 §3.2, §4.2) | Jobs in `<data>/runtime.sqlite` (synchronous = FULL). Delay 0..`maxDelaySeconds`, integer seconds, earliest delivery; other values reject. Payload ≤ `maxPayloadBytes`. Backoff 5 s doubling up to 10 min, with jitter; given up after `minAttempts` failed deliveries (logged without payload, not kept). A delivery may run `minJobMinutes` + 1 min. `retryAfterSeconds` redelivers after `min(value, maxDelaySeconds)` without counting. A delivery interrupted by a stop counts as failed at the next start. An error of the runner itself (the database failing) is logged and retried after 1 s, doubling up to 60 s; a job's result that could not be recorded is kept in memory and written again the same way, so the job neither runs twice nor waits for a restart (unless the process ends first) |
| Schedule (requirements v1 §6) | Five-field UTC cron, day-of-month/day-of-week OR rule; a run due while the previous one runs is skipped; missed runs are not made up; at shutdown a running run gets 30 s, then the runtime stops without it (logged) |
| HTTP (requirements v1 §3) | Matching on the raw path, case-sensitive; `.`/`..` (also `%2e`), `%2F`, `%5C`, `\` and empty interior segments never match; `GET` implies `HEAD`; 404 / 405 otherwise. The `Request` has the public origin and exactly the received path (a path the URL parser would rewrite is refused), the original headers minus hop-by-hop headers and the headers named in `Connection` (RFC 9110 §7.6.1), with `Host` set to the public URL's host, and the body bytes. At most 1024 connections (`maxConnections`) and 256 requests at the bot at once (`maxConcurrentRequests`, then 503). The response streams back unchanged (all `Set-Cookie` headers kept). A throwing `fetch` answers 500. Query strings and bodies are never logged |
| Background work (js-module v1 §3.3) | `app.fetch` gets `ctx.waitUntil` for HTTP requests and for in-process Gateway deliveries. The work keeps running in the process after the response for as long as the process lives; rejections are logged. On shutdown, after the HTTP server, queue and forwarder stop and before the databases close, the runtime waits up to `backgroundGraceMs` (default 30 s) and then abandons what is left |
| `/gateway-events` | Never reachable from outside (also under `/*`, in any case or percent-encoded spelling); Gateway events reach the route only in-process |
| Gateway session | `GET /gateway/bot`, IDENTIFY with exactly the declared intents, heartbeat with jitter and zombie detection, RESUME on resumable closes and op 7, op 9 handling, fatal close codes 4004 and 4010–4014 stop the runtime, identify spacing ≥ 5 s and `session_start_limit` respected; no HELLO within 30 s of opening the socket closes it and reconnects with backoff; a connection the runtime gives up on (no heartbeat ACK, op 7, op 9, no HELLO) is replaced without waiting for its close event, which a dead peer may never send. After 3 consecutive connections to the resume URL without any event, the runtime asks `/gateway/bot` and starts a new session when it answers; while it does not answer either, the session is kept and RESUME is tried again. One shard |
| Filter rules (gateway filter rules v1) | Pre-filters and first-match rules with `compileGatewayRules`; state updates after the rules; `d` is never logged |
| Tracked state (§5) | Owned threads (archived, parent_id), DM channels, managed roles per guild, in `<data>/runtime.sqlite`; kept for the declared days after the last event, then pruned hourly; bound **5000** entries per kind (`maxTrackedEntries`, at least 1000; the cost model of gateway filter rules v1 §3.3 assumes at most 5000, so a larger bound can make rules cost more than the deployer check computed), least recently seen evicted first; a failed write is retried after 1 s, doubling up to 60 s, while the rules go on with the state in memory; cleared when the token belongs to another bot user |
| Watched channels (§5, js-module v1 §4.7) | The `gateway` port when `gateway.watch` is declared: `setWatchedChannels` checks the ids (snowflakes, duplicates removed, at most `watch.channels.max`), replaces the list in one transaction in `<data>/runtime.sqlite` and resolves after the write; an unchanged list is not written. The list survives restarts and new releases; a release with a lower `max` keeps the lowest ids. Cleared with the rest of the tracked state when the token belongs to another bot user |
| Delivery (gateway protocol v1) | Deterministic ids (§3); `data` forwarded byte for byte as received; Ed25519 signature over timestamp + body with a new timestamp per attempt; durable outbox (survives restarts); 10 s timeout; retries after 10 s, 30 s, 2 min, 10 min, 30 min (6 deliveries), `Retry-After` honoured on 429; other statuses dropped. Outbox bound **10000** events (`maxOutboxEvents`), oldest dropped first. At most once per bot: the ids of events the outbox finished with are kept 24 h (at most 100000, oldest forgotten first) and a re-added id is ignored. A delivery that timed out still counts against 16 unsettled bot calls (4 × concurrency) until the handler settles; at that bound the outbox pauses. An outbox error (the database failing) is logged and retried after 1 s, doubling up to 60 s, never at once. An event that could not be stored in the outbox is kept in memory (at most `maxOutboxEvents`, oldest dropped first) and stored the same way; it is lost only if the process ends first |
| Signing key (js-module v1 §5) | Ed25519, generated once, `<data>/secrets/gateway-signing-key.pem` (mode 0600); the published test-vector key is refused |
| Operator information | Logs the Interactions Endpoint URL, the OAuth2 redirect, an install link per installation context (requirements v1 §8) and the privileged intents requested |

## Not supported, and limits

- **Discord Interactions need a public HTTPS URL.** Interactions are HTTP requests signed by Discord, so a bot with a `discord-interactions` route only receives them when Discord can reach `<public URL><path>` over HTTPS (for example through a tunnel or reverse proxy you set up), and you set the application's Interactions Endpoint URL to it. Interactions received over the Gateway cannot be turned into Discord-signed requests, so this runtime does not try.
- **One bot per process and per data directory.** No sharding: a bot that Discord requires to shard (close code 4011) cannot run.
- **No timers yet.** A bot that declares `timers` (requirements v1 §10) is refused at start.
- **No service calls.** With one bot per process there is no broker (service protocol v1): a bot that declares `services` (requirements v1 §9) is refused at start.
- **No sandbox.** The bot runs in this process with full Node.js access. js-module v1 §1 forbids a bot from reading files or the environment, but nothing here enforces it: run only bots you trust. The SQL checks above limit what an SQL injection in the bot could do; they are not a sandbox.
- The `fetch` port is the global `fetch` (no added timeout, no proxy).
- File modes 0700/0600 are set on POSIX systems; on Windows protect the data directory with its ACLs.
- Failed jobs are not kept for inspection. Gateway events the bot rejects permanently (4xx) or that fail 6 times are dropped with a log line naming the event id.
- The runtime's own HTTP limits: 1 MiB request bodies by default, 60 s to receive a request, 30 s for headers, 1024 connections, 256 requests at the bot at once.
- The application id and `verify_key` are read from Discord at every start; a start fails while Discord is unreachable.

## Data directory

| Path | Content |
|---|---|
| `bot.sqlite` | The bot's database and the migration records |
| `runtime.sqlite` | Jobs, the Gateway outbox and the delivered event ids, tracked state. `secure_delete` is on, so deleted message content is overwritten |
| `secrets/generated.json` | `x-generate` values. **Back it up**: values in it cannot be recreated |
| `secrets/gateway-signing-key.pem` | The forwarder's signing key. Deleting it rotates the key (the bot gets the new public key at the next start) |

All of it may hold end-user content or secrets: never make it public.

## Tests

```sh
npm install --prefix ../..   # the repository root: packages used by tools/
npm install
npm test
```

`node --test` over `tests/*.spec.mjs` with fakes only (Gateway WebSocket, Discord REST, timers) and temporary SQLite files; nothing is sent over the network except to the test's own local HTTP server. The test files use the `.spec.mjs` suffix and live in `tests/` so that the repository root's `npm test` does not pick them up.
