// JSON-lines logger for the runtime and the bot's `logger` port (js-module v1 §4).
//
// - One JSON object per line: { time, level, source, msg, fields? }.
// - Every string (message, field keys and values) is masked: each registered secret value is
//   replaced by "[REDACTED]" before serialization, so secrets never reach the log even when an
//   error message or a bot's field quotes them (config-schema v1 §3: never in logs).
// - Output stays local (stdout by default); the runtime never sends logs anywhere else.
import { errorMessage } from "./util.mjs";

const LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40 });
const MAX_LINE_BYTES = 16 * 1024;
const MAX_STRING = 4096;
const MAX_DEPTH = 6;
const MAX_ITEMS = 100;
// Every registered secret is masked, however short, and numbers are masked as their decimal text
// (a short secret may garble unrelated log text; leaking it would be worse). Only values with no
// content (empty or whitespace-only strings) are ignored: masking them would mean nothing.
const REDACTED = "[REDACTED]";

export function createLogger({ write = (line) => process.stdout.write(`${line}\n`), level = "info", now = () => Date.now() } = {}) {
  if (!(level in LEVELS)) throw new Error(`unknown log level ${level}`);
  const min = LEVELS[level];
  let secrets = [];

  function mask(s) {
    let out = String(s);
    for (const secret of secrets) if (out.includes(secret)) out = out.split(secret).join(REDACTED);
    return out.length > MAX_STRING ? `${out.slice(0, MAX_STRING)}…` : out;
  }

  function clean(value, depth, seen) {
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "number") {
      if (secrets.includes(String(value))) return REDACTED;
      return Number.isFinite(value) ? value : String(value);
    }
    if (typeof value === "bigint") return mask(value.toString());
    if (typeof value === "string") return mask(value);
    if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol") return undefined;
    if (value instanceof Error) return { name: mask(value.name), message: mask(value.message) };
    if (depth >= MAX_DEPTH) return "[depth]";
    if (seen.has(value)) return "[cycle]";
    // `seen` holds only the ancestors of the value being cleaned: a value is taken out again when
    // it is left, so one that appears twice without containing itself is logged both times.
    seen.add(value);
    try {
      if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((v) => clean(v, depth + 1, seen) ?? null);
      if (ArrayBuffer.isView(value)) return `[${value.byteLength} bytes]`;
      const out = {};
      let n = 0;
      for (const key of Object.keys(value)) {
        if (n++ >= MAX_ITEMS) break;
        const v = clean(value[key], depth + 1, seen);
        if (v !== undefined) Object.defineProperty(out, mask(key), { value: v, enumerable: true, writable: true, configurable: true });
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  function log(lvl, message, fields, source = "runtime") {
    const l = Object.hasOwn(LEVELS, lvl) ? lvl : "info";
    if (LEVELS[l] < min) return;
    const entry = { time: new Date(now()).toISOString(), level: l, source, msg: mask(typeof message === "string" ? message : errorMessage(message)) };
    if (fields !== undefined && fields !== null && typeof fields === "object") {
      const f = clean(fields, 0, new WeakSet());
      if (f && Object.keys(f).length > 0) entry.fields = f;
    }
    let line;
    try {
      line = JSON.stringify(entry);
    } catch {
      line = JSON.stringify({ ...entry, fields: undefined, unserializable: true });
    }
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) line = JSON.stringify({ time: entry.time, level: l, source, msg: entry.msg.slice(0, 1024), truncated: true });
    write(line);
  }

  return {
    log,
    debug: (m, f) => log("debug", m, f),
    info: (m, f) => log("info", m, f),
    warn: (m, f) => log("warn", m, f),
    error: (m, f) => log("error", m, f),
    mask,
    /** Registers values to mask from now on (secrets, tokens, generated keys). */
    addSecret(value) {
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") return;
      const text = String(value);
      if (text.trim() === "") return;
      if (!secrets.includes(text)) secrets = [...secrets, text].sort((a, b) => b.length - a.length);
    },
    /** The `logger` port handed to the bot (js-module v1 §4): `log(level, message, fields?)`. */
    port() {
      return Object.freeze({ log: (lvl, message, fields) => log(lvl, message, fields, "bot") });
    },
  };
}
