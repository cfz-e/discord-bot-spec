// Reference implementation of gateway filter rules v1 (spec/gateway-filter/v1.md): the CEL
// profile check (§3), the requirements v1 §7 deployer checks for rules, and the delivery decision
// (§2). Uses @marcbachmann/cel-js (pure JavaScript, no eval). Never executes bot code.
import { Environment } from "@marcbachmann/cel-js";

/** gateway filter rules v1 §1, §3.2. */
export const FILTER_LIMITS = Object.freeze({ maxRules: 32, maxExpressionBytes: 2048 });

/** The cost model of gateway filter rules v1 §3.3: its assumed sizes and the cost limit. */
export const FILTER_COST = Object.freeze({
  /** Cost of evaluating one node of the expression, and of one iteration of a comprehension. */
  step: 8,
  /** Added cost of every node other than a scalar literal or an identifier: one evaluation error. */
  error: 120,
  /** Size of `d` and of every value selected or indexed from it. */
  eventSize: 16384,
  /** Entries of every list or map in `d`. */
  eventEntries: 250,
  /** Size of each entry of a list or map in `d`, and of every value selected or indexed from one. */
  entrySize: 1024,
  /** Size of `t`, of `bot.user_id`, and of each entry of `bot.role_ids`, `bot.dm_channels`, `bot.watched_channels` and `bot.threads`. */
  idSize: 32,
  /** Entries of `bot.role_ids`. */
  roleIds: 16,
  /** Entries of `bot.threads` and of `bot.dm_channels`. */
  trackedEntries: 5000,
  /** Entries of `bot.watched_channels`: the largest `gateway.watch.channels.max` (requirements v1 §7). */
  watchedEntries: 1000,
  /** Largest allowed sum of the costs of the rules that apply to one event type. */
  maxCostPerEvent: 3000000,
});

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

// ---------------------------------------------------------------------------------------------
// Cost (§3.3). A static upper bound on the work of one evaluation, computed from the AST. Every
// subexpression gets a bound { size, count, item } on its value (abstract sizes as in the CEL
// language definition: a string's size is its length, a list's or map's the sum of its entries'
// sizes) and a cost. `kind` marks values taken from `d` ("event") and entries of such values
// ("entry"). Selecting, indexing and has() cost the size of the key; `in` searches every entry.
// Every node other than a scalar literal or an identifier can end in an evaluation error, which
// `&&`, `||`, `all` and `exists` may absorb so that evaluation goes on, so it also costs one error.

const C = FILTER_COST;
// Values are exact integers up to 2^53, far above the limit; larger ones only ever compare above it.
// 0 × ∞ is 0 (§3.3), so an overflow never makes an empty comprehension costly.
const mul = (a, b) => (a === 0 || b === 0 ? 0 : a * b);
const fin = (n) => (Number.isNaN(n) ? Number.POSITIVE_INFINITY : n);
const bound = (size, count, item, cost, kind = "") => ({ size: fin(size), count: fin(count), item: fin(item), cost: fin(cost), kind });
const scalar = (cost) => bound(1, 1, 1, cost);
const EVENT = (cost) => bound(C.eventSize, C.eventEntries, C.eventSize, cost, "event");
const ENTRY = (cost) => bound(C.entrySize, C.eventEntries, C.entrySize, cost, "entry");
const ID = C.idSize;

function botField(name, cost) {
  switch (name) {
    case "user_id": return bound(ID, ID, 1, cost);
    case "role_ids": return bound(C.roleIds * ID, C.roleIds, ID, cost);
    case "dm_channels": return bound(C.trackedEntries * ID, C.trackedEntries, ID, cost);
    case "watched_channels": return bound(C.watchedEntries * ID, C.watchedEntries, ID, cost);
    case "threads": return bound(C.trackedEntries * 2 * ID, C.trackedEntries, ID, cost);
    default: return bound(ID, ID, ID, cost); // rejected by the deployer checks anyway
  }
}
const BOT_SIZE = ID + C.roleIds * ID + 3 * C.trackedEntries * ID + C.watchedEntries * ID;

/** The bound of a value selected or indexed from `a` (an entry of `a`, or a part of one). */
function part(a, cost) {
  if (a.kind === "event") return EVENT(cost);
  if (a.kind === "entry") return ENTRY(cost);
  return bound(a.item, a.item, a.item, cost);
}

/** Work of `k in a`: one step and one comparison per entry of `a`, on a list or a map. */
const search = (a, k) => mul(a.count, C.step + Math.min(k, a.item));

function costOf(node, scope) {
  if (Array.isArray(node)) return node.map((n) => costOf(n, scope));
  if (!isNode(node)) return scalar(0);
  const b = nodeCost(node, scope);
  return node.op === "value" || node.op === "id" ? b : { ...b, cost: fin(b.cost + C.error) };
}

function nodeCost(node, scope) {
  const { op, args } = node;
  const S = C.step;
  const sub = (n) => costOf(n, scope);
  switch (op) {
    case "value": {
      const len = typeof args === "string" ? [...args].length : args instanceof Uint8Array ? args.length : 1;
      return bound(Math.max(1, len), Math.max(1, len), 1, S);
    }
    case "id": {
      if (scope.has(args)) return { ...scope.get(args), cost: S };
      if (args === "t") return bound(ID, ID, 1, S);
      if (args === "d") return EVENT(S);
      return bound(BOT_SIZE, 5, 3 * C.trackedEntries * ID, S);
    }
    case "list": {
      const items = args.map(sub);
      const size = items.reduce((s, x) => s + x.size, 0);
      return bound(Math.max(1, size), items.length, Math.max(1, ...items.map((x) => x.size)), S + items.length + items.reduce((s, x) => s + x.cost, 0));
    }
    case "map": {
      const parts = args.flat().map(sub);
      const size = parts.reduce((s, x) => s + x.size, 0);
      return bound(Math.max(1, size), args.length, Math.max(1, ...parts.map((x) => x.size)), S + args.length + parts.reduce((s, x) => s + x.cost, 0));
    }
    case ".":
    case "[]": {
      const [obj, key] = args;
      const a = sub(obj);
      const k = op === "." ? bound([...key].length, 1, 1, 0) : sub(key);
      const cost = S + a.cost + k.cost + k.size;
      if (isNode(obj) && obj.op === "id" && obj.args === "bot" && !scope.has("bot")) {
        return botField(op === "." ? key : isNode(key) && key.op === "value" ? key.args : undefined, cost);
      }
      return part(a, cost);
    }
    case "in": {
      const [a, b] = args.map(sub);
      return scalar(S + a.cost + b.cost + search(b, a.size));
    }
    case "==": case "!=": case "<": case "<=": case ">": case ">=": {
      const [a, b] = args.map(sub);
      return scalar(S + a.cost + b.cost + Math.min(a.size, b.size));
    }
    case "+": {
      const [a, b] = args.map(sub);
      return bound(a.size + b.size, a.count + b.count, Math.max(a.item, b.item), S + a.cost + b.cost + a.size + b.size);
    }
    case "?:": {
      const [c, x, y] = args.map(sub);
      const kind = x.kind === y.kind ? x.kind : "";
      return bound(Math.max(x.size, y.size), Math.max(x.count, y.count), Math.max(x.item, y.item), S + c.cost + Math.max(x.cost, y.cost), kind);
    }
    case "call": {
      const [name, callArgs] = args;
      const xs = callArgs.map(sub);
      const base = S + xs.reduce((s, x) => s + x.cost, 0);
      return scalar(name === "size" ? base + xs.reduce((s, x) => s + x.size, 0) : base);
    }
    case "rcall": {
      const [name, receiver, callArgs] = args;
      const r = sub(receiver);
      if (MACROS.has(name)) {
        const [variable, ...body] = callArgs;
        const inner = new Map(scope);
        const entry = r.kind === "event" || r.kind === "entry" ? ENTRY(0) : bound(r.item, r.item, r.item, 0);
        if (isNode(variable) && variable.op === "id") inner.set(variable.args, entry);
        const b = body.map((n) => costOf(n, inner));
        const cost = S + r.cost + mul(r.count, S + b.reduce((s, x) => s + x.cost, 0));
        if (name === "map") {
          const out = b[b.length - 1] ?? scalar(0);
          return bound(mul(r.count, Math.max(1, out.size)), r.count, out.size, cost + r.count);
        }
        if (name === "filter") return { ...r, cost: fin(cost + r.count) };
        return scalar(cost);
      }
      const xs = callArgs.map(sub);
      return scalar(S + r.cost + r.size + xs.reduce((s, x) => s + x.cost + x.size, 0));
    }
    default: {
      // !, unary -, -, *, /, %, &&, ||: numbers and booleans have constant size.
      const xs = (Array.isArray(args) ? args : [args]).map(sub);
      return scalar(S + xs.reduce((s, x) => s + x.cost, 0));
    }
  }
}

/** The cost of one `when` expression (§3.3), or `Infinity` if it does not parse. */
export function filterExpressionCost(when) {
  let parsed;
  try {
    parsed = parse(when);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
  return costOf(parsed.ast, new Map()).cost;
}

/**
 * The cost of a rule set per event type (§3.3): for each type, the sum of the costs of the rules
 * whose `events` contain it. Returns a Map from event type to cost.
 */
export function gatewayRulesCost(rules) {
  const costs = new Map();
  for (const rule of rules) {
    const cost = filterExpressionCost(rule.when);
    for (const type of new Set(rule.events)) costs.set(type, (costs.get(type) ?? 0) + cost);
  }
  return costs;
}

function costErrors(rules) {
  const errors = [];
  for (const [type, cost] of gatewayRulesCost(rules)) {
    if (cost > C.maxCostPerEvent) errors.push(`gateway rules for ${type} cost ${formatCost(cost)}, more than ${C.maxCostPerEvent}`);
  }
  return errors;
}
const formatCost = (n) => (Number.isFinite(n) ? String(n) : "an unbounded amount");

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
  if (errors.length === 0) {
    const cost = costOf(parsed.ast, new Map()).cost;
    if (cost > C.maxCostPerEvent) errors.push(`cost is ${formatCost(cost)}, more than ${C.maxCostPerEvent}`);
  }
  return { errors: [...new Set(errors)], uses };
}

/** Error strings for one `when` expression (empty = valid in the profile). */
export function checkFilterExpression(when) {
  return inspectFilterExpression(when).errors;
}

/**
 * requirements v1 §7 deployer checks for `gateway` (the schema has already been applied):
 * unique rule names, expressions in the profile, the cost limit per event type, tracking or watch
 * declared for the bot fields used, and the intents tracking needs.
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
  if (errors.length === 0) errors.push(...costErrors(gateway.rules));
  if (uses.has("threads") && !gateway.tracking?.threads) errors.push("gateway rules use bot.threads but tracking.threads is not declared");
  if (uses.has("dm_channels") && !gateway.tracking?.dmChannels) errors.push("gateway rules use bot.dm_channels but tracking.dmChannels is not declared");
  if (uses.has("watched_channels") && !gateway.watch) errors.push("gateway rules use bot.watched_channels but watch is not declared");
  for (const u of uses) {
    if (!["user_id", "role_ids", "threads", "dm_channels", "watched_channels"].includes(u)) errors.push(`gateway rules use unknown field bot.${u}`);
  }
  const intents = Number(gateway.intents);
  if (gateway.tracking?.threads && (intents & INTENT_GUILDS) === 0) errors.push("tracking.threads needs the GUILDS intent");
  if (gateway.tracking?.dmChannels && (intents & INTENT_DIRECT_MESSAGES) === 0) errors.push("tracking.dmChannels needs the DIRECT_MESSAGES intent");
  return errors;
}

// Evaluation errors are cheap (§3.3, Errors). cel-js makes every evaluation error a JavaScript
// Error, which captures a stack trace, and appends the expression's source with the position
// marked, which scans the expression. An expression can produce an error on every iteration of a
// comprehension, so both are turned off while rules are evaluated: the error message keeps its
// summary, and an error costs a small constant. The source is looked up through the `input`
// property of the parser's AST nodes (@marcbachmann/cel-js 8.0.0, pinned in package.json).
const astPrototype = Object.getPrototypeOf(parse("t").ast);
const sourceOf = Object.getOwnPropertyDescriptor(astPrototype, "input");
let evaluating = 0;
if (typeof sourceOf?.get === "function" && sourceOf.configurable) {
  Object.defineProperty(astPrototype, "input", {
    ...sourceOf,
    get() {
      return evaluating > 0 ? undefined : sourceOf.get.call(this);
    },
  });
}

// A realm whose Error is frozen keeps its limit: errors then cost more, but decisions stay the same.
function setStackTraceLimit(limit) {
  try {
    Error.stackTraceLimit = limit;
  } catch {
    // frozen Error
  }
}

function evaluateRule(evaluate, context) {
  const stackTraceLimit = Error.stackTraceLimit;
  evaluating++;
  setStackTraceLimit(0);
  try {
    return evaluate(context);
  } finally {
    evaluating--;
    setStackTraceLimit(stackTraceLimit);
  }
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
    watched_channels: Array.isArray(bot.watched_channels) ? bot.watched_channels.map(String) : [],
  };
}

/**
 * Compiles validated rules into a decision function (gateway filter rules v1 §2). The returned
 * `decide({ t, d, bot })` gives the `reason` to deliver the event with, or `null` to drop it.
 * `errors` counts evaluation errors per rule name (§2 step 3), without any event data.
 * Throws if a rule is not valid in the profile or the rules are over the cost limit (§3.3).
 */
export function compileGatewayRules(rules) {
  const compiled = rules.map((rule) => {
    const errors = checkFilterExpression(rule.when);
    if (errors.length > 0) throw new Error(`gateway rule ${rule.name}: ${errors.join("; ")}`);
    return { name: rule.name, events: new Set(rule.events), evaluate: parse(rule.when) };
  });
  const tooCostly = costErrors(rules);
  if (tooCostly.length > 0) throw new Error(tooCostly.join("; "));
  const allEvents = new Set(compiled.flatMap((r) => [...r.events]));
  const errorCounts = new Map();

  function decide({ t, d, bot }) {
    if (!allEvents.has(t) || d === null || typeof d !== "object" || Array.isArray(d)) return null;
    const self = String(bot?.user_id ?? "");
    if ((t === "MESSAGE_CREATE" || t === "MESSAGE_UPDATE") && d.author && d.author.id === self) return null;
    if (t === "MESSAGE_UPDATE" && typeof d.edited_timestamp !== "string") return null;
    const context = { t, d, bot: botVariable(bot) };
    for (const rule of compiled) {
      if (!rule.events.has(t)) continue;
      let result;
      try {
        result = evaluateRule(rule.evaluate, context);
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
