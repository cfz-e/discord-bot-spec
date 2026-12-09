// js-module v1 §2: where a package's requirements.json, config.schema.json and bundle live,
// read from package.json `exports` alone, as a deployer does.
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { migrationSha256 } from "./migrations.mjs";

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** An error that carries every rule that failed, one string each. */
export class SpecToolError extends Error {
  constructor(message, errors) {
    super(`${message}\n${errors.map((e) => `  - ${e}`).join("\n")}`);
    this.name = "SpecToolError";
    this.errors = errors;
  }
}

export function readPackageJson(root) {
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
}

/** Reads package-relative files from a directory: `(rel) => string | undefined`. */
export function directoryReader(root) {
  return (rel) => {
    try {
      return readFileSync(join(root, rel), "utf8");
    } catch {
      return undefined;
    }
  };
}

/** A package-relative path from an `exports` value: "./a/b.json" -> "a/b.json"; null if not allowed. */
function packagePath(value) {
  if (typeof value !== "string" || !value.startsWith("./")) return null;
  const rel = posix.normalize(value.slice(2));
  if (rel === "." || rel === ".." || rel.startsWith("../") || posix.isAbsolute(rel) || rel.includes("\\")) return null;
  return rel;
}

/** The target of an `exports["."]` value: a string, or the first of the conditions "node", "import", "default" that leads to one. */
function exportTarget(value, depth = 0) {
  if (typeof value === "string") return value;
  if (!isObject(value) || depth > 8) return null;
  for (const condition of ["node", "import", "default"]) {
    if (condition in value) {
      const target = exportTarget(value[condition], depth + 1);
      if (target) return target;
    }
  }
  return null;
}

/**
 * js-module v1 §2: the package-relative path of the ES module that `exports["."]` names. The value
 * is a string or a conditions object, resolved with the "node", "import" and "default" conditions
 * as the Node.js runtime does (runtimes/node/src/package-loader.mjs). Returns `{ path, error }`,
 * one of them null.
 */
export function modulePath(pkg) {
  const target = exportTarget(isObject(pkg) && isObject(pkg.exports) ? pkg.exports["."] : undefined);
  if (!target) return { path: null, error: 'package.json exports["."] names no module for the "node", "import" or "default" condition (js-module v1 §2)' };
  const path = packagePath(target);
  if (path === null) return { path: null, error: 'package.json exports["."] must lead to a path starting with "./", without ".." (js-module v1 §2)' };
  return { path, error: null };
}

/**
 * Reads the js-module v1 §2 layout from a parsed package.json.
 * Returns `{ layout, errors }`; `layout` is null when anything required is missing or malformed.
 */
export function packageLayout(pkg) {
  const errors = [];
  const exp = isObject(pkg) ? pkg.exports : undefined;
  if (!isObject(exp)) {
    return { layout: null, errors: ['package.json has no "exports" object (js-module v1 §2)'] };
  }
  if (!("." in exp)) errors.push('package.json exports has no "." entry (js-module v1 §2)');
  const entry = (key, required) => {
    if (!(key in exp)) {
      if (required) errors.push(`package.json exports has no "${key}" entry (js-module v1 §2)`);
      return null;
    }
    const rel = packagePath(exp[key]);
    if (rel === null) errors.push(`package.json exports["${key}"] must be a plain string path starting with "./", without ".." (js-module v1 §2)`);
    return rel;
  };
  const requirementsPath = entry("./requirements.json", true);
  const configSchemaPath = entry("./config.schema.json", true);
  const bundlePath = entry("./bundle", false);
  if (errors.length > 0) return { layout: null, errors };
  return { layout: { requirementsPath, configSchemaPath, bundlePath }, errors };
}

/**
 * requirements v1 §4 / js-module v1 §2: every migration listed in requirements.json is in the
 * package at its path and matches its sha256. `readText(rel)` returns the file or undefined.
 * Meant for a requirements.json that passed validateRequirements: a list or an entry of the wrong
 * shape is that check's to report and is skipped here, never thrown on.
 */
export function migrationFileErrors(readText, requirements) {
  const errors = [];
  const list = requirements?.sql?.migrations;
  if (!Array.isArray(list)) return errors;
  for (const m of list) {
    if (!isObject(m) || typeof m.path !== "string") continue;
    const content = readText(m.path);
    if (content === undefined) errors.push(`migration ${m.path} is listed in requirements.json but missing from the package`);
    else if (migrationSha256(content) !== m.sha256) errors.push(`migration ${m.path}: sha256 does not match requirements.json`);
  }
  return errors;
}
