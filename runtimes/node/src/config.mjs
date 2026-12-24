// Assembles and validates the bot's configuration (config-schema v1 §3–§6).
//
// Sources, in this order:
//   1. the operator's configuration file (non-secret values, and secrets if the operator wants);
//   2. x-platform-filled values the runtime knows (§5); the operator MUST NOT set them;
//   3. secrets from environment variables, BOT_SECRET_<PATH> (see secretEnvName);
//   4. x-generate values: generated once with crypto randomness, persisted in the data directory,
//      reused on every later start (§4).
// The result is validated with Ajv against the bot's own schema (§6) before createApp.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import Ajv2020Module from "ajv/dist/2020.js";
import { ANNOTATION_KEYWORDS } from "../../../tools/index.mjs";
import { RuntimeError, assertPrivateFile, isObject } from "./util.mjs";

const Ajv2020 = Ajv2020Module.default ?? Ajv2020Module;

export const SECRET_ENV_PREFIX = "BOT_SECRET_";

/** JSON pointer of a path of property names ("[]" = any array item, "*" = any map value). */
export const pointer = (path) => (path.length === 0 ? "" : `/${path.map((p) => String(p).replace(/~/g, "~0").replace(/\//g, "~1")).join("/")}`);

/**
 * Environment variable name for a secret at a `properties`-only path:
 * BOT_SECRET_ + each property name in UPPER_SNAKE_CASE, joined with "__".
 * `{ discord: { oauthClientSecret } }` -> BOT_SECRET_DISCORD__OAUTH_CLIENT_SECRET.
 */
export function secretEnvName(path) {
  const seg = (name) =>
    String(name)
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .replace(/[^A-Za-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .toUpperCase();
  return SECRET_ENV_PREFIX + path.map(seg).join("__");
}

/**
 * Walks the schema through `properties`, `items` and `additionalProperties` (the only places the
 * annotations may be, config-schema v1 §7.1–7.2) and lists the annotated locations.
 */
export function collectAnnotations(schema) {
  const secrets = [];
  const generate = [];
  const platform = [];
  const walk = (node, path, propertiesOnly, depth) => {
    if (!isObject(node) || depth > 64) return;
    if (node["x-secret"] === true) secrets.push({ path, propertiesOnly, schema: node });
    if (typeof node["x-generate"] === "string" && propertiesOnly) generate.push({ path, kind: node["x-generate"], schema: node });
    if (typeof node["x-platform-filled"] === "string" && propertiesOnly) platform.push({ path, source: node["x-platform-filled"], schema: node });
    if (isObject(node.properties)) for (const [k, v] of Object.entries(node.properties)) walk(v, [...path, k], propertiesOnly, depth + 1);
    if (isObject(node.items)) walk(node.items, [...path, "[]"], false, depth + 1);
    if (isObject(node.additionalProperties)) walk(node.additionalProperties, [...path, "*"], false, depth + 1);
  };
  walk(schema, [], true, 0);
  return { secrets, generate, platform };
}

const getAt = (obj, path) => {
  let cur = obj;
  for (const k of path) {
    if (!isObject(cur) || !Object.hasOwn(cur, k)) return undefined;
    cur = cur[k];
  }
  return cur;
};

function setAt(obj, path, value) {
  let cur = obj;
  for (const k of path.slice(0, -1)) {
    if (!Object.hasOwn(cur, k)) Object.defineProperty(cur, k, { value: {}, enumerable: true, writable: true, configurable: true });
    if (!isObject(cur[k])) throw new RuntimeError(`configuration ${pointer(path)}: enclosing ${k} is not an object`);
    cur = cur[k];
  }
  Object.defineProperty(cur, path[path.length - 1], { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Every string and number inside the values at `path` (with "[]" / "*" wildcards), for masking.
 * `skip(at)` leaves out the value at the concrete path `at`.
 */
function collectStrings(value, path, out, skip, at = []) {
  if (path.length === 0) {
    const walk = (v, depth, here) => {
      if (skip(here)) return;
      // Numbers too: a numeric secret must be masked as well (logger.addSecret).
      if (typeof v === "string" || typeof v === "number") out.push(v);
      else if (depth < 32 && v !== null && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, depth + 1, [...here, k]);
    };
    walk(value, 0, at);
    return;
  }
  const [head, ...rest] = path;
  if (head === "[]") {
    if (Array.isArray(value)) for (const [i, v] of value.entries()) collectStrings(v, rest, out, skip, [...at, String(i)]);
  } else if (head === "*") {
    if (isObject(value)) for (const [k, v] of Object.entries(value)) collectStrings(v, rest, out, skip, [...at, k]);
  } else if (isObject(value) && Object.hasOwn(value, head)) collectStrings(value[head], rest, out, skip, [...at, head]);
}

/** True if the instance path (Ajv "/a/0/b") lies inside a secret location. */
function insideSecret(instancePath, secrets) {
  const parts = instancePath === "" ? [] : instancePath.slice(1).split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  return secrets.some(({ path }) => {
    if (parts.length < path.length) return false;
    return path.every((seg, i) => seg === "[]" || seg === "*" || seg === parts[i]);
  });
}

// config-schema v1 §4 generators. randomBytes is a CSPRNG.
const GENERATORS = {
  "random-32": () => randomBytes(32).toString("base64"),
  "versioned-key-32": () => [{ version: 1, key: randomBytes(32).toString("base64") }],
};

/** Persisted generated values: <dataDir>/secrets/generated.json, mode 0600 (a wider mode is refused). */
export function generatedStore(file, { fileMode } = {}) {
  const load = () => {
    if (!existsSync(file)) return {};
    assertPrivateFile(file, fileMode);
    let doc;
    try {
      doc = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      throw new RuntimeError(`${file} is not valid JSON; restore it from a backup (values in it cannot be regenerated)`);
    }
    if (!isObject(doc) || doc.v !== 1 || !isObject(doc.values)) throw new RuntimeError(`${file} has an unknown format`);
    return doc.values;
  };
  const save = (values) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ v: 1, values }, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  };
  return { load, save, file };
}

/**
 * Builds the final configuration. `sources` maps x-platform-filled values to what the runtime
 * knows (undefined = cannot fill). Returns { config, secretValues, generatedNow }.
 */
export function assembleConfig({ schema, operatorConfig = {}, env = {}, sources = {}, store }) {
  if (!isObject(operatorConfig)) throw new RuntimeError("the configuration file must contain a JSON object");
  const config = structuredClone(operatorConfig);
  const errors = [];
  const ann = collectAnnotations(schema);
  const platformPaths = new Set(ann.platform.map((p) => pointer(p.path)));

  // §5: fill every annotated field the runtime can; the operator MUST NOT override it.
  for (const { path, source } of ann.platform) {
    const value = sources[source];
    if (value === undefined) continue; // treated like any other field (§5)
    if (getAt(config, path) !== undefined) {
      errors.push(`${pointer(path)} is filled by the runtime (x-platform-filled: ${source}); remove it from the configuration file`);
      continue;
    }
    setAt(config, path, structuredClone(value));
  }

  // Secrets from the environment, for secret locations reached through `properties` only.
  const names = new Map();
  for (const { path, propertiesOnly, schema: sub } of ann.secrets) {
    if (!propertiesOnly || platformPaths.has(pointer(path))) continue;
    const name = secretEnvName(path);
    if (names.has(name)) {
      errors.push(`secrets ${names.get(name)} and ${pointer(path)} map to the same environment variable ${name}`);
      continue;
    }
    names.set(name, pointer(path));
    const raw = env[name];
    if (raw === undefined || raw === "") continue;
    if (getAt(config, path) !== undefined) {
      errors.push(`${pointer(path)} is set both in the configuration file and in ${name}; keep one`);
      continue;
    }
    let value = raw;
    if (sub.type !== "string") {
      try {
        value = JSON.parse(raw);
      } catch {
        errors.push(`${name} must contain JSON for ${pointer(path)} (its type is not string)`);
        continue;
      }
    }
    setAt(config, path, value);
  }

  // §4: generated values, once per deployment.
  const stored = store ? store.load() : {};
  const used = new Set(ann.generate.map((g) => pointer(g.path)));
  const orphaned = Object.keys(stored).filter((k) => !used.has(k));
  const generatedNow = [];
  let changed = false;
  for (const { path, kind } of ann.generate) {
    const ptr = pointer(path);
    if (getAt(config, path) !== undefined) continue; // the operator supplied it (§4)
    if (Object.hasOwn(stored, ptr)) {
      setAt(config, path, structuredClone(stored[ptr]));
      continue;
    }
    if (orphaned.length > 0) {
      // §4: never generate on an upgrade when a previously generated value is no longer used
      // (the field was most likely moved or renamed); the operator decides.
      errors.push(
        `${ptr} needs a generated value, but ${orphaned.join(", ")} in ${store.file} is no longer used by the schema ` +
          "(config-schema v1 §4). Move the stored value to the new location in that file, or supply it in the configuration, or delete the old entry to generate a new value",
      );
      continue;
    }
    const gen = GENERATORS[kind];
    if (!gen) {
      errors.push(`${ptr}: unknown x-generate value ${kind}`);
      continue;
    }
    const value = gen();
    stored[ptr] = value;
    changed = true;
    generatedNow.push(ptr);
    setAt(config, path, structuredClone(value));
  }
  if (errors.length > 0) throw new RuntimeError("configuration rejected", errors);
  if (changed && store) store.save(stored);

  // The version of a versioned key ({ version, key }, §4) is a small counter, not a secret: masking
  // it would replace every such digit in the log. Only the keys are registered.
  const versionedKeys = ann.generate.filter((g) => g.kind === "versioned-key-32").map((g) => g.path);
  const isKeyVersion = (at) => at.at(-1) === "version" && versionedKeys.some((p) => at.length === p.length + 2 && p.every((k, i) => k === at[i]));
  const secretValues = [];
  for (const { path } of ann.secrets) collectStrings(config, path, secretValues, isKeyVersion);
  return { config, secretValues, generatedNow, annotations: ann };
}

/**
 * config-schema v1 §6: validates the assembled configuration against the bot's schema. Errors at
 * a secret location report only the location and the keyword (§3), never a value.
 */
export function validateConfig(schema, config, annotations = collectAnnotations(schema)) {
  // Same options as discord-bot-spec's own compile check; no defaults, coercion or removal, so the
  // configuration is never changed by validation (§2 rule 6: the bot applies its own defaults).
  const ajv = new Ajv2020({ strict: false, allErrors: true, logger: false });
  for (const keyword of ANNOTATION_KEYWORDS) ajv.addKeyword({ keyword });
  let validate;
  try {
    validate = ajv.compile(schema);
  } catch (err) {
    throw new RuntimeError(`config.schema.json does not compile: ${err.message}`);
  }
  if (validate(config)) return;
  const errors = validate.errors.map((e) => {
    const where = e.instancePath || "/";
    if (insideSecret(e.instancePath, annotations.secrets)) return `${where} failed ${e.keyword} (secret value not shown)`;
    const generated = annotations.generate.some((g) => pointer(g.path) === e.instancePath) || annotations.platform.some((p) => pointer(p.path) === e.instancePath);
    return `${where} ${e.message}${generated ? " (a generated or runtime-filled value: the bot's schema does not accept what the runtime produces)" : ""}`;
  });
  throw new RuntimeError("configuration does not match the bot's config.schema.json", errors);
}
