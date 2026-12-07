import { test } from "node:test";
import assert from "node:assert/strict";
import { readJson } from "./helpers.mjs";
import { checkFilterExpression, compileGatewayRules, gatewayRulesChecks, FILTER_LIMITS } from "../tools/gateway-filter.mjs";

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

test("bot fields used inside a comprehension count for the tracking check", () => {
  const gateway = { protocol: 1, intents: 1, rules: [{ name: "x", events: ["MESSAGE_CREATE"], when: "d.mentions.exists(m, m.id in bot.threads)" }] };
  assert.deepEqual(gatewayRulesChecks(gateway), ["gateway rules use bot.threads but tracking.threads is not declared"]);
});

const baseGateway = () => structuredClone(example.gateway);
const checkCases = {
  "duplicate rule names": [(g) => { g.rules[1].name = g.rules[0].name; }, "duplicate gateway rule name mention"],
  "expression outside the profile": [(g) => { g.rules[0].when = "d.content.matches(\"a\")"; }, "gateway rule mention: function matches is not allowed"],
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
