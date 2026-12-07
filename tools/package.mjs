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
 */
export function migrationFileErrors(readText, requirements) {
  const errors = [];
  for (const m of requirements?.sql?.migrations ?? []) {
    const content = readText(m.path);
    if (content === undefined) errors.push(`migration ${m.path} is listed in requirements.json but missing from the package`);
    else if (migrationSha256(content) !== m.sha256) errors.push(`migration ${m.path}: sha256 does not match requirements.json`);
  }
  return errors;
}
