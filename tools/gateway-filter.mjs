// Reference implementation of gateway filter rules v1 (spec/gateway-filter/v1.md): the CEL
// profile check (§3), the requirements v1 §7 deployer checks for rules, and the delivery decision
// (§2). Uses @marcbachmann/cel-js (pure JavaScript, no eval). Never executes bot code.
import { Environment } from "@marcbachmann/cel-js";

/** gateway filter rules v1 §1, §3.2. */
export const FILTER_LIMITS = Object.freeze({ maxRules: 32, maxExpressionBytes: 2048 });

/** Event types of gateway protocol v1 §2. */
export const GATEWAY_EVENT_TYPES = Object.freeze([
  "MESSAGE_CREATE",
  "MESSAGE_UPDATE",
  "MESSAGE_DELETE",
  "MESSAGE_DELETE_BULK",
  "THREAD_DELETE",
  "GUILD_MEMBER_ADD",
  "MESSAGE_REACTION_ADD",
  "MESSAGE_REACTION_REMOVE",
]);

const INTENT_GUILDS = 1 << 0;
const INTENT_DIRECT_MESSAGES = 1 << 12;

// AST operators of the parser that the profile allows (§3.1). Anything else is rejected.
const ALLOWED_OPS = new Set([
  "value", "id", ".", "[]", "list", "map", "?:", "&&", "||", "!_", "-_",
  "+", "-", "*", "/", "%", "==", "!=", "<", "<=", ">", ">=", "in", "call", "rcall",
]);
const MACROS = new Set(["all", "exists", "exists_one", "filter", "map"]);
const GLOBAL_FUNCTIONS = new Set(["has", "size"]);
const RECEIVER_FUNCTIONS = new Set(["size", "contains", "startsWith", "endsWith", ...MACROS]);
const VARIABLES = new Set(["t", "d", "bot"]);

// The source-text limits of §3.2 are the only size limits; the parser's own limits are set far
// above anything 2048 bytes can produce so they never reject a conforming expression.
const environment = new Environment({ limits: { maxAstNodes: 100000, maxDepth: 4096, maxListElements: 100000, maxMapEntries: 100000, maxCallArguments: 4096 } })
  .registerVariable("t", "string")
  .registerVariable("d", "map")
  .registerVariable("bot", "map");

const utf8Length = (s) => new TextEncoder().encode(s).length;
const isNode = (n) => n !== null && typeof n === "object" && !Array.isArray(n) && typeof n.op === "string";

function parse(when) {
  return environment.parse(when);
}

/**
 * Walks the AST: rejects constructs outside the profile and nested comprehensions, and records
 * which bot fields are used. `bound` holds the comprehension variables in scope.
 */
function inspect(node, errors, used, bound = new Set(), inComprehension = false) {
  if (Array.isArray(node)) {
    for (const child of node) inspect(child, errors, used, bound, inComprehension);
    return;
  }
  if (!isNode(node)) return;
  const { op, args } = node;
  if (!ALLOWED_OPS.has(op)) {
    errors.push(`operator ${op} is not allowed`);
    return;
  }
  if (op === "value") return;
  if (op === "id") {
    if (!VARIABLES.has(args) && !bound.has(args)) errors.push(`unknown identifier ${args}`);
    return;
  }
  if ((op === "." || op === "[]") && isNode(args[0]) && args[0].op === "id" && args[0].args === "bot" && !bound.has("bot")) {
    const field = op === "." ? args[1] : isNode(args[1]) && args[1].op === "value" ? args[1].args : undefined;
    if (typeof field === "string") used.add(field);
    else errors.push("bot may only be indexed with a literal field name");
  }
  if (op === "call") {
    const [name, callArgs] = args;
    if (!GLOBAL_FUNCTIONS.has(name)) errors.push(`function ${name} is not allowed`);
    inspect(callArgs, errors, used, bound, inComprehension);
    return;
  }
  if (op === "rcall") {
    const [name, receiver, callArgs] = args;
    if (!RECEIVER_FUNCTIONS.has(name)) {
      errors.push(`function ${name} is not allowed`);
      return;
    }
    inspect(receiver, errors, used, bound, inComprehension);
    if (MACROS.has(name)) {
      if (inComprehension) errors.push(`nested comprehension ${name} is not allowed`);
      const [variable, ...body] = callArgs;
      const inner = new Set(bound);
      if (isNode(variable) && variable.op === "id") inner.add(variable.args);
      inspect(body, errors, used, inner, true);
    } else {
      inspect(callArgs, errors, used, bound, inComprehension);
    }
    return;
  }
  inspect(args, errors, used, bound, inComprehension);
}

/**
 * Checks one `when` expression against the CEL profile of gateway filter rules v1 §3.
 * Returns `{ errors, uses }`: error strings (empty = valid) and the `bot` fields it reads.
 */
export function inspectFilterExpression(when) {
  const errors = [];
  const uses = new Set();
  if (typeof when !== "string" || when.length === 0) return { errors: ["expression is empty"], uses };
  const bytes = utf8Length(when);
  if (bytes > FILTER_LIMITS.maxExpressionBytes) {
    return { errors: [`expression is ${bytes} bytes, more than ${FILTER_LIMITS.maxExpressionBytes}`], uses };
  }
  let parsed;
  try {
    parsed = parse(when);
  } catch (err) {
    return { errors: [`does not parse: ${String(err.message).split("\n")[0]}`], uses };
  }
  inspect(parsed.ast, errors, uses);
  if (errors.length === 0) {
    const checked = parsed.check();
    if (!checked.valid) errors.push(`does not type-check: ${checked.error?.message?.split("\n")[0] ?? "invalid"}`);
    else if (checked.type !== "bool" && checked.type !== "dyn") errors.push(`result type is ${checked.type}, not bool`);
  }
  return { errors: [...new Set(errors)], uses };
}

/** Error strings for one `when` expression (empty = valid in the profile). */
export function checkFilterExpression(when) {
  return inspectFilterExpression(when).errors;
}

/**
 * requirements v1 §7 deployer checks for `gateway` (the schema has already been applied):
 * unique rule names, expressions in the profile, tracking declared for the bot fields used,
 * and the intents tracking needs.
 */
export function gatewayRulesChecks(gateway) {
  const errors = [];
  if (!gateway || !Array.isArray(gateway.rules)) return errors;
  const names = new Set();
  const uses = new Set();
  for (const rule of gateway.rules) {
    if (names.has(rule.name)) errors.push(`duplicate gateway rule name ${rule.name}`);
    names.add(rule.name);
    const result = inspectFilterExpression(rule.when);
    for (const e of result.errors) errors.push(`gateway rule ${rule.name}: ${e}`);
    for (const u of result.uses) uses.add(u);
  }
  if (uses.has("threads") && !gateway.tracking?.threads) errors.push("gateway rules use bot.threads but tracking.threads is not declared");
  if (uses.has("dm_channels") && !gateway.tracking?.dmChannels) errors.push("gateway rules use bot.dm_channels but tracking.dmChannels is not declared");
  for (const u of uses) {
    if (!["user_id", "role_ids", "threads", "dm_channels"].includes(u)) errors.push(`gateway rules use unknown field bot.${u}`);
  }
  const intents = Number(gateway.intents);
  if (gateway.tracking?.threads && (intents & INTENT_GUILDS) === 0) errors.push("tracking.threads needs the GUILDS intent");
  if (gateway.tracking?.dmChannels && (intents & INTENT_DIRECT_MESSAGES) === 0) errors.push("tracking.dmChannels needs the DIRECT_MESSAGES intent");
  return errors;
}

// JSON → CEL values (gateway filter rules v1 §4) need no conversion: the evaluator reads values
// parsed by JSON.parse as they are (JavaScript numbers are CEL doubles) and looks up only own
// properties, so keys such as "constructor" or "__proto__" behave like any other key. Values are
// not copied: a copy through assignment would turn a "__proto__" key into a prototype.

function botVariable(bot = {}) {
  return {
    user_id: String(bot.user_id ?? ""),
    role_ids: Array.isArray(bot.role_ids) ? bot.role_ids.map(String) : [],
    threads: bot.threads !== null && typeof bot.threads === "object" && !Array.isArray(bot.threads) ? bot.threads : {},
    dm_channels: Array.isArray(bot.dm_channels) ? bot.dm_channels.map(String) : [],
  };
}

/**
 * Compiles validated rules into a decision function (gateway filter rules v1 §2). The returned
 * `decide({ t, d, bot })` gives the `reason` to deliver the event with, or `null` to drop it.
 * `errors` counts evaluation errors per rule name (§2 step 3), without any event data.
 * Throws if a rule is not valid in the profile.
 */
export function compileGatewayRules(rules) {
  const compiled = rules.map((rule) => {
    const errors = checkFilterExpression(rule.when);
    if (errors.length > 0) throw new Error(`gateway rule ${rule.name}: ${errors.join("; ")}`);
    return { name: rule.name, events: new Set(rule.events), evaluate: parse(rule.when) };
  });
  const allEvents = new Set(compiled.flatMap((r) => [...r.events]));
  const errorCounts = new Map();

  function decide({ t, d, bot }) {
    if (!allEvents.has(t) || d === null || typeof d !== "object") return null;
    const self = String(bot?.user_id ?? "");
    if ((t === "MESSAGE_CREATE" || t === "MESSAGE_UPDATE") && d.author && d.author.id === self) return null;
    if (t === "MESSAGE_UPDATE" && typeof d.edited_timestamp !== "string") return null;
    const context = { t, d, bot: botVariable(bot) };
    for (const rule of compiled) {
      if (!rule.events.has(t)) continue;
      let result;
      try {
        result = rule.evaluate(context);
      } catch {
        errorCounts.set(rule.name, (errorCounts.get(rule.name) ?? 0) + 1);
        continue;
      }
      if (result === true) return rule.name;
    }
    return null;
  }

  return { decide, errors: errorCounts };
}
