// Small helpers shared by the runtime modules.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";

export const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const utf8Length = (s) => Buffer.byteLength(s, "utf8");
export const sha256hex = (s) => createHash("sha256").update(s).digest("hex");
export const SNOWFLAKE_RE = /^[0-9]{1,20}$/;
export const isSnowflake = (v) => typeof v === "string" && SNOWFLAKE_RE.test(v);

/** An error the runtime reports to the operator: a message plus every rule that failed. */
export class RuntimeError extends Error {
  constructor(message, errors = []) {
    super(errors.length > 0 ? `${message}\n${errors.map((e) => `  - ${e}`).join("\n")}` : message);
    this.name = "RuntimeError";
    this.errors = errors;
  }
}

/**
 * Refuses a file holding secrets (the signing key, generated secrets) that group or others may
 * access: on POSIX its mode must be 0600 or narrower. Windows has no such mode bits; skipped there.
 * `platform` and `stat` are for tests.
 */
export function assertPrivateFile(file, { platform = process.platform, stat = statSync } = {}) {
  if (platform === "win32") return;
  const mode = stat(file).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new RuntimeError(`${file} has mode ${mode.toString(8).padStart(4, "0")}, wider than 0600; it holds secrets, so restrict it (chmod 600) and check who could have read it`);
  }
}

/** The timer functions the runtime uses; tests inject fakes. */
export const defaultTimers = Object.freeze({
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (id) => clearInterval(id),
});

/** Largest delay setTimeout accepts; longer waits are re-armed. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** Resolves after `ms` using the injected timers. Never rejects. */
export function delay(timers, ms) {
  return new Promise((resolve) => timers.setTimeout(resolve, Math.max(0, ms)));
}

/** Waits for a promise for at most `ms`; resolves `{ timedOut: true }` on timeout. */
export function withTimeout(promise, timers, ms) {
  let id;
  const timeout = new Promise((resolve) => {
    id = timers.setTimeout(() => resolve({ timedOut: true }), ms);
  });
  return Promise.race([
    promise.then(
      (value) => ({ value }),
      (error) => ({ error, rejected: true }),
    ),
    timeout,
  ]).finally(() => timers.clearTimeout(id));
}

/** A message for an unknown thrown value, without assuming it is an Error. */
export function errorMessage(err) {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  try {
    return String(err);
  } catch {
    return "unprintable error";
  }
}
