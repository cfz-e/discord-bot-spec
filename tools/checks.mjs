// Reference implementation of the deployer checks that JSON Schema cannot express:
// config-schema v1 §7 and requirements v1 §4, §6, §7, §8, §9. No I/O. The §7 rule checks use the
// CEL parser through gateway-filter.mjs.
import { gatewayRulesChecks } from "./gateway-filter.mjs";

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Reference implementation of the config-schema v1 §7 deployer checks 1–3 and 5 (placement of the
 * annotations, no secret inside an enclosing default/examples). Returns a list of error strings.
 *
 * Value paths use "*" for "any array element / any map value".
 */
export function configSchemaChecks(schema) {
  const errors = [];
  const secretPaths = []; // { pointer, valuePath }
  const withDefaults = []; // { pointer, valuePath, values }

  // allowed.secret: reached through properties/items/additionalProperties only
  // allowed.fill:   reached through properties only (x-generate, x-platform-filled, x-toggle)
  const walk = (node, pointer, allowed, valuePath) => {
    if (Array.isArray(node)) {
      node.forEach((child, i) => walk(child, `${pointer}/${i}`, { secret: false, fill: false }, null));
      return;
    }
    if (!isObject(node)) return;
    const at = pointer || "/";
    if (node["x-secret"] === true) {
      if (!allowed.secret) errors.push(`x-secret at ${at} is not reached through properties/items/additionalProperties only`);
      else secretPaths.push({ pointer: at, valuePath });
    }
    for (const k of ["x-generate", "x-platform-filled", "x-toggle"]) {
      if (k in node && !allowed.fill) errors.push(`${k} at ${at} is not reached through properties only`);
    }
    const values = [];
    if ("default" in node) values.push(node.default);
    if (Array.isArray(node.examples)) values.push(...node.examples);
    if (values.length && valuePath) withDefaults.push({ pointer: at, valuePath, values });

    for (const [key, child] of Object.entries(node)) {
      if (key === "properties" && isObject(child)) {
        for (const [name, sub] of Object.entries(child)) {
          walk(sub, `${pointer}/properties/${name}`, allowed, valuePath && [...valuePath, name]);
        }
      } else if ((key === "items" || key === "additionalProperties") && isObject(child)) {
        walk(child, `${pointer}/${key}`, { secret: allowed.secret, fill: false }, valuePath && [...valuePath, "*"]);
      } else {
        walk(child, `${pointer}/${key}`, { secret: false, fill: false }, null);
      }
    }
  };
  walk(schema, "", { secret: true, fill: true }, []);

  const hasValueAt = (value, path) => {
    if (path.length === 0) return value !== undefined;
    const [head, ...rest] = path;
    if (head === "*") {
      const children = Array.isArray(value) ? value : isObject(value) ? Object.values(value) : [];
      return children.some((c) => hasValueAt(c, rest));
    }
    return isObject(value) && head in value && hasValueAt(value[head], rest);
  };
  for (const s of secretPaths) {
    for (const d of withDefaults) {
      const isPrefix = d.valuePath.length < s.valuePath.length && d.valuePath.every((seg, i) => seg === s.valuePath[i]);
      if (isPrefix && d.values.some((v) => hasValueAt(v, s.valuePath.slice(d.valuePath.length)))) {
        errors.push(`default/examples at ${d.pointer} contain a value at secret location ${s.pointer}`);
      }
    }
  }
  return errors;
}

/** Number of subschemas anywhere in the document annotated with the given x-platform-filled value. */
export function countPlatformFilled(schema, value) {
  let n = 0;
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isObject(node)) return;
    if (node["x-platform-filled"] === value) n++;
    Object.values(node).forEach(walk);
  };
  walk(schema);
  return n;
}

/**
 * Discord permission flag names and bit positions, as known to this reference implementation.
 * Discord's documentation (https://discord.com/developers/docs/topics/permissions) is authoritative;
 * a deployer keeps its own table up to date.
 */
export const DISCORD_PERMISSION_BITS = Object.freeze({
  CREATE_INSTANT_INVITE: 0, KICK_MEMBERS: 1, BAN_MEMBERS: 2, ADMINISTRATOR: 3, MANAGE_CHANNELS: 4,
  MANAGE_GUILD: 5, ADD_REACTIONS: 6, VIEW_AUDIT_LOG: 7, PRIORITY_SPEAKER: 8, STREAM: 9,
  VIEW_CHANNEL: 10, SEND_MESSAGES: 11, SEND_TTS_MESSAGES: 12, MANAGE_MESSAGES: 13, EMBED_LINKS: 14,
  ATTACH_FILES: 15, READ_MESSAGE_HISTORY: 16, MENTION_EVERYONE: 17, USE_EXTERNAL_EMOJIS: 18,
  VIEW_GUILD_INSIGHTS: 19, CONNECT: 20, SPEAK: 21, MUTE_MEMBERS: 22, DEAFEN_MEMBERS: 23,
  MOVE_MEMBERS: 24, USE_VAD: 25, CHANGE_NICKNAME: 26, MANAGE_NICKNAMES: 27, MANAGE_ROLES: 28,
  MANAGE_WEBHOOKS: 29, MANAGE_GUILD_EXPRESSIONS: 30, USE_APPLICATION_COMMANDS: 31,
  REQUEST_TO_SPEAK: 32, MANAGE_EVENTS: 33, MANAGE_THREADS: 34, CREATE_PUBLIC_THREADS: 35,
  CREATE_PRIVATE_THREADS: 36, USE_EXTERNAL_STICKERS: 37, SEND_MESSAGES_IN_THREADS: 38,
  USE_EMBEDDED_ACTIVITIES: 39, MODERATE_MEMBERS: 40, VIEW_CREATOR_MONETIZATION_ANALYTICS: 41,
  USE_SOUNDBOARD: 42, CREATE_GUILD_EXPRESSIONS: 43, CREATE_EVENTS: 44, USE_EXTERNAL_SOUNDS: 45,
  SEND_VOICE_MESSAGES: 46, SET_VOICE_CHANNEL_STATUS: 48, SEND_POLLS: 49, USE_EXTERNAL_APPS: 50,
  PIN_MESSAGES: 51, BYPASS_SLOWMODE: 52,
});

/** requirements v1 §8.1: permissions bitfield as a decimal string. Throws on an unknown name. */
export function permissionsBitfield(names = []) {
  let bits = 0n;
  for (const name of names) {
    const bit = DISCORD_PERMISSION_BITS[name];
    if (bit === undefined) throw new Error(`unknown Discord permission ${name}`);
    bits |= 1n << BigInt(bit);
  }
  return bits.toString();
}

/**
 * Reference implementation of the requirements v1 deployer checks (§4 migration names, §6 range
 * order, §7 gateway rules, §8 permission names, §9 operation names) and of the cross-file checks
 * config-schema v1 §7.4 and §7.6. The §9 check that every `input` compiles needs a JSON Schema
 * validator and lives in validate.mjs.
 * `configSchema` is optional.
 */
export function requirementsChecks(req, configSchema) {
  const errors = [];
  const seen = new Set();
  for (const m of req.sql?.migrations ?? []) {
    if (seen.has(m.name)) errors.push(`duplicate migration name ${m.name}`);
    seen.add(m.name);
    if (m.path.split("/").pop() !== m.name) errors.push(`migration name ${m.name} is not the last segment of ${m.path}`);
  }
  if (req.schedule) {
    for (const field of req.schedule.cron.split(" ")) {
      for (const item of field.split(",")) {
        const range = item.split("/")[0];
        const [lo, hi] = range.split("-");
        if (hi !== undefined && Number(lo) > Number(hi)) errors.push(`cron range ${range} is reversed`);
      }
    }
  }
  for (const [context, install] of Object.entries(req.discord?.install ?? {})) {
    for (const name of install.permissions ?? []) {
      if (!(name in DISCORD_PERMISSION_BITS)) errors.push(`unknown Discord permission ${name} in discord.install.${context}`);
    }
  }
  if (req.gateway) errors.push(...gatewayRulesChecks(req.gateway));
  const ops = new Set();
  for (const op of req.services?.provides ?? []) {
    if (ops.has(op.name)) errors.push(`duplicate service operation name ${op.name}`);
    ops.add(op.name);
  }
  if (req.services?.provides && configSchema) {
    const n = countPlatformFilled(configSchema, "services.public_keys");
    if (n !== 1) errors.push(`services.provides declared but config.schema.json has ${n} services.public_keys fields (need exactly 1)`);
  }
  if (req.gateway && configSchema) {
    const n = countPlatformFilled(configSchema, "gateway.public_keys");
    if (n !== 1) errors.push(`gateway declared but config.schema.json has ${n} gateway.public_keys fields (need exactly 1)`);
  }
  return errors;
}
