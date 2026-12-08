#!/usr/bin/env node
// CLI: discord-bot-runtime <bot-package-dir> --config <file> --data <dir> --public-url <url> [options]
import { parseArgs } from "node:util";
import { startRuntime } from "../src/index.mjs";

const USAGE = `Usage: discord-bot-runtime <bot-package-dir> --data <dir> --public-url <url> [options]

Runs a discord-bot-spec v1 js-module bot in this process.

Options:
  --config <file>          Operator configuration (JSON object). Secrets may be in it or in
                           BOT_SECRET_* environment variables.
  --data <dir>             Data directory (databases, generated secrets, signing key). Required.
  --public-url <url>       Origin the bot is served at, e.g. https://bot.example.test. Required.
  --port <n>               HTTP port (default 8787).
  --host <addr>            HTTP listen address (default 127.0.0.1).
  --entry main|bundle      Import exports["."] (default) or exports["./bundle"].
  --bot-token-file <file>  Read the bot token from a file instead of DISCORD_BOT_TOKEN.
  --log-level <level>      debug, info (default), warn or error.
  --job-concurrency <n>    Jobs delivered at once (default 4).
  --max-body-bytes <n>     Largest request body accepted (default 1048576).
  --max-connections <n>    Open HTTP connections at most (default 1024).
  --max-concurrent-requests <n>
                           Requests at the bot at once; more get 503 (default 256).
  --no-gateway             Do not connect to the Discord Gateway (events are not received).
  --check                  Validate the package, configuration and capabilities, then exit.
  -h, --help               Show this help.`;

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: "string" },
      data: { type: "string" },
      "public-url": { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      entry: { type: "string" },
      "bot-token-file": { type: "string" },
      "log-level": { type: "string" },
      "job-concurrency": { type: "string" },
      "max-body-bytes": { type: "string" },
      "max-connections": { type: "string" },
      "max-concurrent-requests": { type: "string" },
      "no-gateway": { type: "boolean" },
      check: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
} catch (err) {
  fail(`${err.message}\n\n${USAGE}`);
}
const { values, positionals } = args;
if (values.help) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}
if (positionals.length !== 1) fail(USAGE);

const int = (name, v, min, max) => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) fail(`--${name} must be an integer from ${min} to ${max}`);
  return n;
};
if (values.entry !== undefined && values.entry !== "main" && values.entry !== "bundle") fail("--entry must be main or bundle");

let runtime;
let stopping = false;
async function shutdown(code) {
  if (stopping) return;
  stopping = true;
  try {
    await runtime?.close();
  } finally {
    process.exit(code);
  }
}

try {
  runtime = await startRuntime({
    packageDir: positionals[0],
    configFile: values.config,
    dataDir: values.data,
    publicUrl: values["public-url"],
    port: int("port", values.port, 0, 65535),
    host: values.host,
    entry: values.entry,
    botTokenFile: values["bot-token-file"],
    logLevel: values["log-level"],
    jobConcurrency: int("job-concurrency", values["job-concurrency"], 1, 256),
    maxBodyBytes: int("max-body-bytes", values["max-body-bytes"], 1, 100 * 1024 * 1024),
    maxConnections: int("max-connections", values["max-connections"], 1, 1_000_000),
    maxConcurrentRequests: int("max-concurrent-requests", values["max-concurrent-requests"], 1, 1_000_000),
    gateway: !values["no-gateway"],
    check: Boolean(values.check),
    onFatal: () => shutdown(1),
  });
} catch (err) {
  // RuntimeError messages name rules and fields only; secrets are masked.
  fail(`discord-bot-runtime: ${err.message}`);
}
if (values.check) process.exit(0);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (stopping) process.exit(130); // a second signal forces the exit
    shutdown(0);
  });
}
