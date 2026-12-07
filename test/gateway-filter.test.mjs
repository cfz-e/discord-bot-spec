import { test } from "node:test";
import assert from "node:assert/strict";
import { readJson } from "./helpers.mjs";
import { checkFilterExpression, compileGatewayRules, gatewayRulesChecks, filterExpressionCost, gatewayRulesCost, FILTER_LIMITS, FILTER_COST } from "../tools/gateway-filter.mjs";

const vectors = readJson("test-vectors/gateway-filter/v1.json");
const example = readJson("examples/requirements.json");

test("discord-bot-spec/gateway-filter is the same module and imports no Node.js built-in", async () => {
  const viaExport = await import("discord-bot-spec/gateway-filter");
  assert.equal(viaExport.compileGatewayRules, compileGatewayRules);
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../tools/gateway-filter.mjs", import.meta.url), "utf8");
  const imports = [...source.matchAll(/^\s*import\s[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ["@marcbachmann/cel-js"]);
});

test("the example rule set in the vectors is the one in examples/requirements.json", () => {
  assert.deepEqual(vectors.rule_sets.find((s) => s.name === "example").rules, example.gateway.rules);
});

for (const set of vectors.rule_sets) {
  const filter = compileGatewayRules(set.rules);
  for (const c of set.cases) {
    test(`decision [${set.name}] ${c.name}: ${c.why}`, () => {
      assert.equal(filter.decide({ t: c.t, d: structuredClone(c.d), bot: vectors.bot }), c.expected);
    });
  }
}

test("evaluation errors are counted per rule, without event data", () => {
  const set = vectors.rule_sets.find((s) => s.name === "fall-through");
  const filter = compileGatewayRules(set.rules);
  filter.decide({ t: set.cases[0].t, d: set.cases[0].d, bot: vectors.bot });
  assert.equal(filter.errors.get("missing-field"), 1);
  assert.deepEqual([...filter.errors.keys()], ["missing-field"]);
});

for (const when of vectors.expressions.valid) {
  test(`profile accepts: ${when.length > 80 ? `${when.slice(0, 77)}...` : when}`, () => {
    assert.deepEqual(checkFilterExpression(when), []);
  });
}

for (const { when, why } of vectors.expressions.invalid) {
  test(`profile rejects (${why}): ${when.length > 60 ? `${when.slice(0, 57)}...` : when}`, () => {
    assert.notDeepEqual(checkFilterExpression(when), []);
  });
}

for (const { when, cost, how } of vectors.expressions.costs) {
  test(`cost ${cost}: ${when}`, () => {
    assert.equal(filterExpressionCost(when), cost, how);
  });
}

test("expressions rejected for their cost are within the length limit, so the cost is what rejects them", () => {
  const costly = vectors.expressions.invalid.filter((x) => x.why.startsWith("cost over the limit"));
  assert.ok(costly.length >= 5);
  for (const { when } of costly) {
    assert.ok(new TextEncoder().encode(when).length <= FILTER_LIMITS.maxExpressionBytes, when);
    assert.ok(filterExpressionCost(when) > FILTER_COST.maxCostPerEvent, when);
    assert.deepEqual(checkFilterExpression(when).filter((e) => !e.startsWith("cost is")), [], when);
  }
});

test("an expression that does not parse has an infinite cost", () => {
  assert.equal(filterExpressionCost("d.content =="), Number.POSITIVE_INFINITY);
});

test("the example rules stay well within the cost limit for every event type", () => {
  for (const [type, cost] of gatewayRulesCost(example.gateway.rules)) assert.ok(cost * 3 <= FILTER_COST.maxCostPerEvent, `${type} ${cost}`);
});

test("expression length is counted in UTF-8 bytes", () => {
  const ascii = `"${"a".repeat(FILTER_LIMITS.maxExpressionBytes - 8)}" != ""`; // exactly the limit
  assert.equal(new TextEncoder().encode(ascii).length, FILTER_LIMITS.maxExpressionBytes);
  assert.deepEqual(checkFilterExpression(ascii), []);
  const cjk = `"${"你".repeat(700)}" != ""`; // 709 characters, 2108 bytes
  assert.ok(checkFilterExpression(cjk).some((e) => e.includes("bytes")));
});

test("keys such as constructor and __proto__ are ordinary keys, never prototype members", () => {
  const rules = [
    { name: "inherited", events: ["MESSAGE_CREATE"], when: "has(d.constructor) || has(d.toString) || \"hasOwnProperty\" in bot.threads" },
    { name: "own-proto-key", events: ["MESSAGE_CREATE"], when: "has(d.__proto__) && d.__proto__.x == 1" },
  ];
  const filter = compileGatewayRules(rules);
  const bot = { user_id: "1", threads: {} };
  assert.equal(filter.decide({ t: "MESSAGE_CREATE", d: JSON.parse('{"author":{"id":"2"}}'), bot }), null);
  assert.equal(filter.decide({ t: "MESSAGE_CREATE", d: JSON.parse('{"author":{"id":"2"},"__proto__":{"x":1}}'), bot }), "own-proto-key");
});

test("compileGatewayRules refuses an expression outside the profile", () => {
  assert.throws(() => compileGatewayRules([{ name: "x", events: ["MESSAGE_CREATE"], when: "d.content.matches(\"a\")" }]), /not allowed/);
});

for (const set of vectors.cost_rule_sets) {
  test(`cost rule set [${set.name}] is ${set.within_limit ? "within" : "over"} the limit: ${set.why}`, () => {
    if (set.costs) assert.deepEqual(Object.fromEntries(gatewayRulesCost(set.rules)), set.costs);
    for (const cost of gatewayRulesCost(set.rules).values()) assert.ok(Number.isSafeInteger(cost));
    const gateway = { protocol: 1, intents: 1 | (1 << 12), tracking: { threads: { days: 1 }, dmChannels: { days: 1 } }, rules: set.rules };
    const errors = gatewayRulesChecks(gateway);
    if (set.within_limit) {
      assert.deepEqual(errors, []);
      assert.doesNotThrow(() => compileGatewayRules(set.rules));
    } else {
      assert.ok(errors.length > 0 && errors.every((e) => e.includes("more than")), errors.join("; "));
      assert.throws(() => compileGatewayRules(set.rules), /more than/);
    }
  });
}

// Each rule is within the limit; four of them on one event type are not (§3.3).
const costlyRule = (name, events) => ({ name, events, when: "d.mention_roles.exists(r, r in bot.role_ids) || d.channel_id in bot.threads || d.id in bot.threads || d.guild_id in bot.threads" });
const costlyGateway = (eventsOf) => ({ protocol: 1, intents: 1, tracking: { threads: { days: 1 } }, rules: [0, 1, 2, 3].map((i) => costlyRule(`r${i}`, eventsOf(i))) });

test("the cost limit applies to the sum of the rules for one event type", () => {
  const one = filterExpressionCost(costlyRule("r", []).when);
  assert.ok(one <= FILTER_COST.maxCostPerEvent && 4 * one > FILTER_COST.maxCostPerEvent, String(one));
  const errors = gatewayRulesChecks(costlyGateway(() => ["MESSAGE_CREATE"]));
  assert.deepEqual(errors, [`gateway rules for MESSAGE_CREATE cost ${4 * one}, more than ${FILTER_COST.maxCostPerEvent}`]);
  assert.deepEqual(gatewayRulesCost(costlyGateway(() => ["MESSAGE_CREATE"]).rules), new Map([["MESSAGE_CREATE", 4 * one]]));
});

test("rules for different event types do not add up", () => {
  assert.deepEqual(gatewayRulesChecks(costlyGateway((i) => [i < 2 ? "MESSAGE_CREATE" : "MESSAGE_UPDATE"])), []);
});

test("compileGatewayRules refuses rules over the cost limit", () => {
  assert.throws(() => compileGatewayRules(costlyGateway(() => ["MESSAGE_CREATE"]).rules), /more than/);
  assert.throws(() => compileGatewayRules([{ name: "x", events: ["MESSAGE_CREATE"], when: "bot.dm_channels.exists(x, x in bot.dm_channels)" }]), /cost is/);
});

test("bot fields used inside a comprehension count for the tracking check", () => {
  const gateway = { protocol: 1, intents: 1, rules: [{ name: "x", events: ["MESSAGE_CREATE"], when: "d.mentions.exists(m, bot.threads[m.id].archived)" }] };
  assert.deepEqual(gatewayRulesChecks(gateway), ["gateway rules use bot.threads but tracking.threads is not declared"]);
});

const baseGateway = () => structuredClone(example.gateway);
const checkCases = {
  "duplicate rule names": [(g) => { g.rules[1].name = g.rules[0].name; }, "duplicate gateway rule name mention"],
  "expression outside the profile": [(g) => { g.rules[0].when = "d.content.matches(\"a\")"; }, "gateway rule mention: function matches is not allowed"],
  "expression over the cost limit": [(g) => { g.rules[0].when = "bot.dm_channels.exists(x, x in bot.dm_channels)"; }, "gateway rule mention: cost is 1000255035, more than 3000000"],
  "bot.threads without tracking.threads": [(g) => { delete g.tracking.threads; }, "gateway rules use bot.threads but tracking.threads is not declared"],
  "bot.dm_channels without tracking.dmChannels": [(g) => { delete g.tracking.dmChannels; }, "gateway rules use bot.dm_channels but tracking.dmChannels is not declared"],
  "unknown bot field": [(g) => { g.rules[0].when = "bot.owner_id == \"1\""; }, "gateway rules use unknown field bot.owner_id"],
  "tracking.threads without GUILDS": [(g) => { g.intents &= ~1; }, "tracking.threads needs the GUILDS intent"],
  "tracking.dmChannels without DIRECT_MESSAGES": [(g) => { g.intents &= ~(1 << 12); }, "tracking.dmChannels needs the DIRECT_MESSAGES intent"],
};

test("deployer checks: the example gateway passes", () => {
  assert.deepEqual(gatewayRulesChecks(baseGateway()), []);
});

for (const [name, [mutate, expected]] of Object.entries(checkCases)) {
  test(`deployer checks: ${name}`, () => {
    const g = baseGateway();
    mutate(g);
    assert.ok(gatewayRulesChecks(g).includes(expected), gatewayRulesChecks(g).join("; "));
  });
}
