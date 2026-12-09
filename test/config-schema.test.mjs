import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readJson, newAjv, errorsOf, configSchemaChecks } from "./helpers.mjs";

const meta = readJson("schemas/config-schema/v1.json");
const example = readJson("examples/config.schema.json");
const validateMeta = newAjv().compile(meta);
const S = "https://json-schema.org/draft/2020-12/schema";

/** Wraps one property schema into a minimal root document. */
const doc = (prop, extraRoot = {}) => ({ $schema: S, type: "object", properties: { a: prop }, ...extraRoot });
const nested = (prop) => doc({ type: "object", properties: { b: prop } });

test("example config.schema.json passes the meta schema", () => {
  assert.ok(validateMeta(example), errorsOf(validateMeta));
});

test("example config.schema.json passes the deployer checks", () => {
  assert.deepEqual(configSchemaChecks(example), []);
});

test("all annotation values are accepted where allowed", () => {
  const ok = [
    doc({ type: "string", "x-secret": true }),
    doc({ type: "array", "x-secret": true, "x-generate": "versioned-key-32" }),
    doc({ type: "string", "x-secret": true, "x-generate": "random-32" }),
    doc({ type: "string", "x-secret": true, "x-platform-filled": "discord.bot_token" }),
    doc({ type: "string", "x-platform-filled": "discord.application.id" }),
    doc({ type: "string", "x-platform-filled": "discord.application.verify_key" }),
    doc({ type: "string", "x-platform-filled": "discord.oauth.redirect_uri" }),
    doc({ type: "string", "x-platform-filled": "deployment.public_url" }),
    doc({ type: "array", "x-platform-filled": "gateway.public_keys" }),
    doc({ type: "array", "x-platform-filled": "services.public_keys" }),
    doc({ type: "boolean", default: true, "x-toggle": true }),
    nested({ type: "boolean", default: false, "x-toggle": true, title: "Switch", description: "On or off." }),
    doc({ type: "array", items: { type: "object", properties: { k: { type: "string", "x-secret": true } } } }),
    doc({ type: "object", additionalProperties: { type: "string", "x-secret": true } }),
    doc({ $ref: "#/$defs/plain" }, { $defs: { plain: { type: "string", default: "x" } } }),
    doc({ type: "string", default: "UTC", examples: ["Asia/Taipei"] }),
    doc({ type: "object", additionalProperties: false, if: true, then: true, not: false }),
    doc({ type: "array", "x-secret": true, items: { type: "object", additionalProperties: false, if: true, then: true } }),
  ];
  for (const d of ok) {
    assert.ok(validateMeta(d), `${JSON.stringify(d)}: ${errorsOf(validateMeta)}`);
    assert.deepEqual(configSchemaChecks(d), [], JSON.stringify(d));
  }
});

const invalid = {
  "root type array": { $schema: S, type: "array" },
  "missing $schema": { type: "object" },
  "other dialect": { $schema: "http://json-schema.org/draft-07/schema#", type: "object" },
  "broken JSON Schema keyword": doc({ type: 5 }),
  "unknown x- keyword (typo)": nested({ type: "string", "x-secrets": true }),
  "unknown x- keyword on the root": { $schema: S, type: "object", "x-ui": {} },
  "external $ref": doc({ $ref: "https://attacker.example/s.json" }),
  "relative external $ref": doc({ $ref: "other.json#/x" }),
  "$id on the root": { $schema: S, $id: "https://example.test/c.json", type: "object" },
  "$id in a subschema": doc({ $id: "https://example.test/x", type: "string" }),
  "$anchor": doc({ $anchor: "a", type: "string" }),
  "$dynamicAnchor": doc({ $dynamicAnchor: "meta", type: "string" }),
  "x-secret false": nested({ type: "string", "x-secret": false }),
  "secret with default": nested({ type: "string", "x-secret": true, default: "x" }),
  "secret with enum": nested({ type: "string", "x-secret": true, enum: ["a"] }),
  "default below a secret (items)": doc({ type: "array", "x-secret": true, items: { type: "string", default: "s3cr3t" } }),
  "examples below a secret (properties)": doc({ type: "object", "x-secret": true, properties: { key: { type: "string", examples: ["s3cr3t"] } } }),
  "const in allOf below a secret": doc({ type: "string", "x-secret": true, allOf: [{ const: "s3cr3t" }] }),
  "enum deep below a secret": doc({ type: "array", "x-secret": true, items: { type: "object", properties: { k: { anyOf: [{ enum: ["s"] }] } } } }),
  "$ref inside a secret": doc({ type: "object", "x-secret": true, properties: { k: { $ref: "#/$defs/k" } } }, { $defs: { k: { type: "string" } } }),
  "$ref on the secret itself": doc({ "x-secret": true, $ref: "#/$defs/k" }, { $defs: { k: { type: "string" } } }),
  "unknown generator": nested({ type: "string", "x-secret": true, "x-generate": "uuid" }),
  "generated but not secret": nested({ type: "string", "x-generate": "random-32" }),
  "random-32 on an array": nested({ type: "array", "x-secret": true, "x-generate": "random-32" }),
  "versioned-key-32 on a string": nested({ type: "string", "x-secret": true, "x-generate": "versioned-key-32" }),
  "generated and platform-filled": nested({ type: "string", "x-secret": true, "x-generate": "random-32", "x-platform-filled": "discord.bot_token" }),
  "value not in the fixed list": nested({ type: "string", "x-platform-filled": "discord.guild.id" }),
  "public_url typed as number": nested({ type: "number", "x-platform-filled": "deployment.public_url" }),
  "public_keys typed as string": nested({ type: "string", "x-platform-filled": "gateway.public_keys" }),
  "services public_keys typed as string": nested({ type: "string", "x-platform-filled": "services.public_keys" }),
  "services public_keys marked secret": nested({ type: "array", "x-secret": true, "x-platform-filled": "services.public_keys" }),
  "platform-filled without type": nested({ "x-platform-filled": "discord.application.id" }),
  "bot token not marked secret": nested({ type: "string", "x-platform-filled": "discord.bot_token" }),
  "non-secret source marked secret": nested({ type: "string", "x-secret": true, "x-platform-filled": "discord.application.id" }),
  "deep inside items": doc({ type: "array", items: { type: "object", properties: { k: { type: "string", "x-platform-filled": "nope" } } } }),
  "x-toggle false": nested({ type: "boolean", default: true, "x-toggle": false }),
  "x-toggle without default": nested({ type: "boolean", "x-toggle": true }),
  "x-toggle without type": nested({ default: true, "x-toggle": true }),
  "x-toggle on a string": nested({ type: "string", default: "on", "x-toggle": true }),
  "x-toggle with a non-boolean default": nested({ type: "boolean", default: "true", "x-toggle": true }),
  "x-toggle on a secret": nested({ type: "boolean", "x-secret": true, "x-toggle": true }),
  "x-toggle and x-platform-filled": nested({ type: "boolean", default: true, "x-toggle": true, "x-platform-filled": "discord.application.id" }),
  "x-toggle and x-generate": nested({ type: "boolean", default: true, "x-toggle": true, "x-generate": "random-32" }),
  "x-toggles (typo)": nested({ type: "boolean", default: true, "x-toggles": true }),
  "inside $defs": { $schema: S, type: "object", $defs: { k: { type: "string", "x-secret": "yes" } } },
};
for (const [name, d] of Object.entries(invalid)) {
  test(`meta schema rejects: ${name}`, () => {
    assert.equal(validateMeta(d), false);
  });
}

const misplaced = {
  "x-generate inside items": [doc({ type: "array", items: { type: "string", "x-secret": true, "x-generate": "random-32" } }), "x-generate at /properties/a/items"],
  "x-platform-filled in anyOf": [doc({ anyOf: [{ type: "string", "x-platform-filled": "deployment.public_url" }] }), "x-platform-filled at /properties/a/anyOf/0"],
  "x-platform-filled behind $ref": [doc({ $ref: "#/$defs/u" }, { $defs: { u: { type: "string", "x-platform-filled": "deployment.public_url" } } }), "x-platform-filled at /$defs/u"],
  "x-secret in an anyOf branch": [doc({ type: "string", anyOf: [{ "x-secret": true }] }), "x-secret at /properties/a/anyOf/0"],
  "x-secret behind $ref": [doc({ $ref: "#/$defs/s" }, { $defs: { s: { type: "string", "x-secret": true } } }), "x-secret at /$defs/s"],
  "x-secret in then": [doc({ type: "string", if: true, then: { "x-secret": true } }), "x-secret at /properties/a/then"],
  "x-toggle inside items": [doc({ type: "array", items: { type: "boolean", default: true, "x-toggle": true } }), "x-toggle at /properties/a/items"],
  "x-toggle in anyOf": [doc({ anyOf: [{ type: "boolean", default: true, "x-toggle": true }] }), "x-toggle at /properties/a/anyOf/0"],
  "x-toggle behind $ref": [doc({ $ref: "#/$defs/t" }, { $defs: { t: { type: "boolean", default: true, "x-toggle": true } } }), "x-toggle at /$defs/t"],
  "x-toggle in additionalProperties": [doc({ type: "object", additionalProperties: { type: "boolean", default: true, "x-toggle": true } }), "x-toggle at /properties/a/additionalProperties"],
  "x-secret in patternProperties": [doc({ type: "object", patternProperties: { "^k": { type: "string", "x-secret": true } } }), "x-secret at /properties/a/patternProperties/^k"],
};
for (const [name, [d, prefix]] of Object.entries(misplaced)) {
  test(`deployer check flags: ${name}`, () => {
    assert.ok(validateMeta(d), errorsOf(validateMeta));
    const errors = configSchemaChecks(d);
    assert.equal(errors.length, 1, errors.join("; "));
    assert.ok(errors[0].startsWith(prefix), errors[0]);
  });
}

test("deployer check flags a secret inside an enclosing default or examples", () => {
  const parentDefault = doc({ type: "object", default: { token: "s3cr3t" }, properties: { token: { type: "string", "x-secret": true } } });
  const rootExamples = { $schema: S, type: "object", examples: [{ keys: [{ key: "s3cr3t" }] }], properties: { keys: { type: "array", items: { type: "object", properties: { key: { type: "string", "x-secret": true } } } } } };
  const unrelated = doc({ type: "object", default: { other: "x" }, properties: { token: { type: "string", "x-secret": true }, other: { type: "string" } } });
  for (const d of [parentDefault, rootExamples, unrelated]) assert.ok(validateMeta(d), errorsOf(validateMeta));
  assert.equal(configSchemaChecks(parentDefault).length, 1);
  assert.equal(configSchemaChecks(rootExamples).length, 1);
  assert.deepEqual(configSchemaChecks(unrelated), []);
});

test("example schema compiles and accepts a filled configuration", () => {
  const ajv = newAjv();
  for (const k of ["x-secret", "x-generate", "x-platform-filled", "x-toggle"]) ajv.addKeyword({ keyword: k, schemaType: ["boolean", "string"] });
  const validate = ajv.compile(example);
  const random32 = () => randomBytes(32).toString("base64");
  const config = {
    discord: {
      applicationId: "100000000000000001",
      publicKey: "0".repeat(63) + "1",
      botToken: "fake-token",
      oauthClientId: "100000000000000001",
      oauthClientSecret: "fake-secret",
      oauthRedirectUri: "https://bot.example.test/oauth/callback",
    },
    publicBaseUrl: "https://bot.example.test",
    allowedGuildIds: ["100000000000000030"],
    masterKeys: [{ version: 1, key: random32() }],
    gateway: { publicKeys: ["0".repeat(63) + "2"] },
    services: { publicKeys: ["0".repeat(63) + "3"] },
    features: { welcomeMessage: true },
  };
  assert.ok(validate(config), errorsOf(validate));
  assert.equal(random32().length, 44);
  for (const bad of [
    (c) => { c.publicBaseUrl = "https://bot.example.test/sub"; },
    (c) => { c.allowedGuildIds = ["000000000000000000"]; },
    (c) => { delete c.gateway.publicKeys; },
    (c) => { c.features = { welcomeMessage: "yes" }; },
  ]) {
    const c = structuredClone(config);
    bad(c);
    assert.equal(validate(c), false);
  }
});
