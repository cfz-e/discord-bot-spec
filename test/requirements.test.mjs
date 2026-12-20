import { test } from "node:test";
import assert from "node:assert/strict";
import { readJson, newAjv, errorsOf, requirementsChecks, permissionsBitfield } from "./helpers.mjs";

const schema = readJson("schemas/requirements/v1.json");
const example = readJson("examples/requirements.json");
const exampleConfigSchema = readJson("examples/config.schema.json");
const validate = newAjv().compile(schema);

function variant(mutate) {
  const doc = structuredClone(example);
  mutate(doc);
  return doc;
}

test("example requirements.json is valid", () => {
  assert.ok(validate(example), errorsOf(validate));
});

test("example passes the deployer checks, together with the example config schema", () => {
  assert.deepEqual(requirementsChecks(example, exampleConfigSchema), []);
});

test("minimal document (http only) is valid", () => {
  const doc = { v: 1, kind: "js-module", http: { routes: [{ path: "/interactions", methods: ["POST"], role: "discord-interactions" }] } };
  assert.ok(validate(doc), errorsOf(validate));
});

const valid = {
  "x- extension at the top level": (d) => { d["x-note"] = { anything: true }; },
  "root path": (d) => { d.http.routes.push({ path: "/", methods: ["GET"] }); },
  "catch-all prefix": (d) => { d.http.routes.push({ path: "/*", methods: ["GET"] }); },
  "path with sub-delims, colon and at": (d) => { d.http.routes.push({ path: "/a:b@c/d;e=f", methods: ["GET"] }); },
  "cron with lists, ranges and steps": (d) => { d.schedule.cron = "*/15 0-6,12 1-31/2 */3 1-5"; },
  "cron with leading zeros": (d) => { d.schedule.cron = "05 09 01 01 0"; },
  "gateway with a single rule and no tracking": (d) => { d.gateway.rules = [{ name: "dm", events: ["MESSAGE_CREATE"], when: "!has(d.guild_id)" }]; delete d.gateway.tracking; },
  "gateway rules for member and reaction events": (d) => { d.gateway.rules.push({ name: "join", events: ["GUILD_MEMBER_ADD"], when: "true" }, { name: "reaction", events: ["MESSAGE_REACTION_ADD", "MESSAGE_REACTION_REMOVE"], when: "has(d.guild_id) && d.user_id != bot.user_id" }); },
  "gateway rule names with digits, dash and underscore":(d) => { d.gateway.rules[0].name = "a0-_z"; },
  "gateway tracking with one kind only": (d) => { delete d.gateway.tracking.dmChannels; },
  "gateway tracking days 365": (d) => { d.gateway.tracking.threads.days = 365; },
  "gateway watch max 1": (d) => { d.gateway.watch.channels.max = 1; },
  "gateway watch max 1000": (d) => { d.gateway.watch.channels.max = 1000; },
  "install: guild with applications.commands only": (d) => { d.discord.install.guild = { scopes: ["applications.commands"] }; },
  "install: guild with bot and empty permissions": (d) => { d.discord.install.guild = { scopes: ["bot"], permissions: [] }; },
  "install: user only": (d) => { d.discord.install = { user: { scopes: ["applications.commands"] } }; },
  "install: guild and user": (d) => { d.discord.install.user = { scopes: ["applications.commands"] }; },
  "timers: maxPending 1": (d) => { d.timers.maxPending = 1; },
  "timers: maxPending 10000": (d) => { d.timers.maxPending = 10000; },
  "services: calls only, no route needed": (d) => { d.services = { calls: true }; d.http.routes = d.http.routes.filter((r) => r.role !== "service-calls"); },
  "services: provides without calls": (d) => { delete d.services.calls; },
  "services: write operation without timeout": (d) => { d.services.provides.push({ name: "notes.add", description: "Adds a note.", kind: "write", input: { type: "object" } }); },
  "services: name with several segments and digits": (d) => { d.services.provides[0].name = "a.b_2.c3"; },
  "services: timeout 60": (d) => { d.services.provides[0].timeoutSeconds = 60; },
  "install: permission name not in the reference table (deployer check, not schema)": (d) => { d.discord.install.guild.permissions.push("SOME_FUTURE_PERMISSION"); },
};
for (const [name, mutate] of Object.entries(valid)) {
  test(`accepts: ${name}`, () => {
    const doc = variant(mutate);
    assert.ok(validate(doc), errorsOf(validate));
  });
}

const invalid = {
  "v other than 1": (d) => { d.v = 2; },
  "kind container (reserved)": (d) => { d.kind = "container"; },
  "missing http": (d) => { delete d.http; },
  "unknown top-level field": (d) => { d.alarms = {}; },
  "timers: empty object": (d) => { d.timers = {}; },
  "timers: maxPending 0": (d) => { d.timers.maxPending = 0; },
  "timers: maxPending 10001": (d) => { d.timers.maxPending = 10001; },
  "timers: maxPending not an integer": (d) => { d.timers.maxPending = 1.5; },
  "timers: unknown field": (d) => { d.timers.precisionSeconds = 1; },
  "services: empty object": (d) => { d.services = {}; },
  "services: calls false": (d) => { d.services.calls = false; },
  "services: empty provides": (d) => { d.services.provides = []; },
  "services: provides without the service-calls route": (d) => { d.http.routes = d.http.routes.filter((r) => r.role !== "service-calls"); },
  "services: service-calls route on another path": (d) => { d.http.routes.find((r) => r.role === "service-calls").path = "/calls"; },
  "services: service-calls route without POST": (d) => { d.http.routes.find((r) => r.role === "service-calls").methods = ["GET"]; },
  "services: operation name with a capital letter": (d) => { d.services.provides[0].name = "Notes.search"; },
  "services: operation name with an empty segment": (d) => { d.services.provides[0].name = "notes..search"; },
  "services: operation name with a slash": (d) => { d.services.provides[0].name = "notes/search"; },
  "services: operation without description": (d) => { delete d.services.provides[0].description; },
  "services: unknown kind": (d) => { d.services.provides[0].kind = "admin"; },
  "services: input that is not an object schema": (d) => { d.services.provides[0].input = { type: "string" }; },
  "services: input without type": (d) => { d.services.provides[0].input = { properties: {} }; },
  "services: timeout 0": (d) => { d.services.provides[0].timeoutSeconds = 0; },
  "services: timeout 61": (d) => { d.services.provides[0].timeoutSeconds = 61; },
  "services: unknown operation field": (d) => { d.services.provides[0].public = true; },
  "services: unknown services field": (d) => { d.services.uses = ["x"]; },
  "x- extension in a nested object": (d) => { d.queue["x-priority"] = 1; },
  "unknown route field": (d) => { d.http.routes[0].public = true; },
  "gateway without a gateway-events route": (d) => { d.http.routes = d.http.routes.filter((r) => r.role !== "gateway-events"); },
  "gateway-events role on another path": (d) => { d.http.routes[1].path = "/hooks/gw"; },
  "gateway-events role without POST": (d) => { d.http.routes[1].methods = ["GET"]; },
  "discord-interactions role without POST": (d) => { d.http.routes[0].methods = ["GET"]; },
  "discord-oauth-callback role without GET": (d) => { d.http.routes[2].methods = ["POST"]; },
  "role used twice": (d) => { d.http.routes.push({ path: "/interactions2", methods: ["POST"], role: "discord-interactions" }); },
  "role on a prefix route": (d) => { d.http.routes[0].path = "/interactions/*"; },
  "path with query": (d) => { d.http.routes[3].path = "/preferences?x=1"; },
  "wildcard in the middle": (d) => { d.http.routes[3].path = "/a/*/b"; },
  "dot-dot segment": (d) => { d.http.routes[3].path = "/a/../b"; },
  "dot segment": (d) => { d.http.routes[3].path = "/a/./b"; },
  "empty segment": (d) => { d.http.routes[3].path = "/a//b"; },
  "trailing slash": (d) => { d.http.routes[3].path = "/preferences/"; },
  "percent-encoding": (d) => { d.http.routes[3].path = "/a%2Fb"; },
  "space in path": (d) => { d.http.routes[3].path = "/a b"; },
  "non-ASCII path": (d) => { d.http.routes[3].path = "/設定"; },
  "unknown method": (d) => { d.http.routes[0].methods = ["FETCH"]; },
  "dialect other than sqlite": (d) => { d.sql.dialect = "postgres"; },
  "missing batchAtomic": (d) => { delete d.sql.batchAtomic; },
  "batchAtomic false": (d) => { d.sql.batchAtomic = false; },
  "removed features field": (d) => { d.sql.features = ["json1"]; },
  "migration path escaping the package": (d) => { d.sql.migrations[0].path = "../evil.sql"; },
  "absolute migration path": (d) => { d.sql.migrations[0].path = "/etc/evil.sql"; },
  "uppercase sha256": (d) => { d.sql.migrations[0].sha256 = "A".repeat(64); },
  "delivery other than at-least-once": (d) => { d.queue.delivery = "exactly-once"; },
  "fractional delay": (d) => { d.queue.maxDelaySeconds = 1.5; },
  "delay above 86400": (d) => { d.queue.maxDelaySeconds = 86401; },
  "minJobMinutes above 60": (d) => { d.queue.minJobMinutes = 61; },
  "missing minAttempts": (d) => { delete d.queue.minAttempts; },
  "minAttempts 0": (d) => { d.queue.minAttempts = 0; },
  "cron with six fields": (d) => { d.schedule.cron = "0 0 * * * *"; },
  "cron with names": (d) => { d.schedule.cron = "0 0 * * MON"; },
  "cron minute 60": (d) => { d.schedule.cron = "60 * * * *"; },
  "cron out of range everywhere": (d) => { d.schedule.cron = "99 99 99 99 99"; },
  "cron day-of-month 0": (d) => { d.schedule.cron = "0 0 0 * *"; },
  "cron day-of-week 7": (d) => { d.schedule.cron = "0 0 * * 7"; },
  "cron step 0": (d) => { d.schedule.cron = "*/0 * * * *"; },
  "cron bare dashes": (d) => { d.schedule.cron = "- - - - -"; },
  "cron empty list items": (d) => { d.schedule.cron = ", , , , ,"; },
  "cron double space": (d) => { d.schedule.cron = "0  * * * *"; },
  "unknown gateway event in a rule": (d) => { d.gateway.rules[0].events.push("GUILD_CREATE"); },
  "duplicate event in a rule": (d) => { d.gateway.rules[0].events.push("MESSAGE_CREATE"); },
  "rule without events": (d) => { d.gateway.rules[0].events = []; },
  "rule without when": (d) => { delete d.gateway.rules[0].when; },
  "empty when": (d) => { d.gateway.rules[0].when = ""; },
  "when longer than 2048 characters": (d) => { d.gateway.rules[0].when = "a".repeat(2049); },
  "rule name with upper case": (d) => { d.gateway.rules[0].name = "Mention"; },
  "rule name longer than 32": (d) => { d.gateway.rules[0].name = "a".repeat(33); },
  "unknown rule field": (d) => { d.gateway.rules[0].priority = 1; },
  "no rules": (d) => { d.gateway.rules = []; },
  "more than 32 rules": (d) => { d.gateway.rules = Array.from({ length: 33 }, (_, i) => ({ name: `r${i}`, events: ["MESSAGE_CREATE"], when: "true" })); },
  "removed events field": (d) => { d.gateway.events = ["MESSAGE_CREATE"]; },
  "removed filter field": (d) => { d.gateway.filter = { reasons: ["mention"] }; },
  "unknown tracking kind": (d) => { d.gateway.tracking.roles = { days: 1 }; },
  "tracking days 0": (d) => { d.gateway.tracking.threads.days = 0; },
  "tracking days 366": (d) => { d.gateway.tracking.threads.days = 366; },
  "tracking without days": (d) => { d.gateway.tracking.threads = {}; },
  "watch max 0": (d) => { d.gateway.watch.channels.max = 0; },
  "watch max 1001": (d) => { d.gateway.watch.channels.max = 1001; },
  "watch max not an integer": (d) => { d.gateway.watch.channels.max = 1.5; },
  "watch without channels": (d) => { d.gateway.watch = {}; },
  "watch channels without max": (d) => { d.gateway.watch.channels = {}; },
  "unknown watch field": (d) => { d.gateway.watch.threads = { max: 1 }; },
  "gateway protocol 2": (d) => { d.gateway.protocol = 2; },
  "discord without install": (d) => { d.discord = {}; },
  "unknown discord field": (d) => { d.discord.commands = []; },
  "install with no context": (d) => { d.discord.install = {}; },
  "unknown install context": (d) => { d.discord.install.channel = { scopes: ["bot"] }; },
  "guild install without scopes": (d) => { delete d.discord.install.guild.scopes; },
  "guild install with empty scopes": (d) => { d.discord.install.guild.scopes = []; },
  "guild install with an unknown scope": (d) => { d.discord.install.guild.scopes.push("identify"); },
  "guild install with duplicate scopes": (d) => { d.discord.install.guild.scopes.push("bot"); },
  "guild permissions without the bot scope": (d) => { d.discord.install.guild.scopes = ["applications.commands"]; },
  "permissions as a number": (d) => { d.discord.install.guild.permissions = 3072; },
  "permissions as a numeric string": (d) => { d.discord.install.guild.permissions = ["3072"]; },
  "lower-case permission name": (d) => { d.discord.install.guild.permissions.push("send_messages"); },
  "duplicate permission name": (d) => { d.discord.install.guild.permissions.push("VIEW_CHANNEL"); },
  "user install with the bot scope": (d) => { d.discord.install.user = { scopes: ["bot"] }; },
  "user install with two scopes": (d) => { d.discord.install.user = { scopes: ["applications.commands", "applications.commands"] }; },
  "user install with permissions": (d) => { d.discord.install.user = { scopes: ["applications.commands"], permissions: ["SEND_MESSAGES"] }; },
  "unknown field in an install context": (d) => { d.discord.install.guild.integrationType = 0; },
};
for (const [name, mutate] of Object.entries(invalid)) {
  test(`rejects: ${name}`, () => {
    assert.equal(validate(variant(mutate)), false);
  });
}

test("deployer checks: duplicate and mismatched migration names", () => {
  const doc = variant((d) => {
    d.sql.migrations[1].name = d.sql.migrations[0].name;
  });
  assert.ok(validate(doc), errorsOf(validate));
  const errors = requirementsChecks(doc);
  assert.ok(errors.some((e) => e.startsWith("duplicate migration name")), errors.join("; "));
  assert.ok(errors.some((e) => e.includes("is not the last segment")), errors.join("; "));
});

test("deployer checks: reversed cron range", () => {
  const doc = variant((d) => { d.schedule.cron = "0 5-1 * * *"; });
  assert.ok(validate(doc), errorsOf(validate));
  assert.deepEqual(requirementsChecks(doc), ["cron range 5-1 is reversed"]);
});

test("deployer checks: gateway needs exactly one gateway.public_keys field", () => {
  const noKeys = structuredClone(exampleConfigSchema);
  delete noKeys.properties.gateway.properties.publicKeys["x-platform-filled"];
  assert.equal(requirementsChecks(example, noKeys).length, 1);
  const withoutGateway = variant((d) => { delete d.gateway; });
  assert.deepEqual(requirementsChecks(withoutGateway, noKeys), []);
});

test("deployer checks: duplicate service operation names", () => {
  const doc = variant((d) => { d.services.provides.push(structuredClone(d.services.provides[0])); });
  assert.ok(validate(doc), errorsOf(validate));
  assert.deepEqual(requirementsChecks(doc), ["duplicate service operation name notes.search"]);
});

test("deployer checks: services.provides needs exactly one services.public_keys field", () => {
  const noKeys = structuredClone(exampleConfigSchema);
  delete noKeys.properties.services.properties.publicKeys["x-platform-filled"];
  assert.deepEqual(requirementsChecks(example, noKeys), ["services.provides declared but config.schema.json has 0 services.public_keys fields (need exactly 1)"]);
  const callsOnly = variant((d) => { d.services = { calls: true }; });
  assert.deepEqual(requirementsChecks(callsOnly, noKeys), []);
});

test("example intents equal GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT", () => {
  assert.equal(example.gateway.intents, (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15));
});

test("deployer checks: unknown permission name", () => {
  const doc = variant((d) => { d.discord.install.guild.permissions.push("SOME_FUTURE_PERMISSION"); });
  assert.ok(validate(doc), errorsOf(validate));
  assert.deepEqual(requirementsChecks(doc), ["unknown Discord permission SOME_FUTURE_PERMISSION in discord.install.guild"]);
});

test("example permissions bitfield", () => {
  // VIEW_CHANNEL 1<<10, SEND_MESSAGES 1<<11, SEND_MESSAGES_IN_THREADS 1<<38,
  // CREATE_PUBLIC_THREADS 1<<35, READ_MESSAGE_HISTORY 1<<16, ADD_REACTIONS 1<<6
  assert.equal(permissionsBitfield(example.discord.install.guild.permissions), "309237713984");
  assert.equal(permissionsBitfield([]), "0");
  assert.equal(permissionsBitfield(["BYPASS_SLOWMODE"]), (2n ** 52n).toString());
});

test("deployer checks: every service operation input compiles as a self-contained JSON Schema", async () => {
  const { validateRequirements } = await import("../tools/validate.mjs");
  assert.deepEqual(validateRequirements(example, exampleConfigSchema), []);
  const external = variant((d) => { d.services.provides[0].input = { type: "object", properties: { q: { $ref: "https://example.test/q.json" } } }; });
  assert.ok(validate(external), errorsOf(validate));
  const errors = validateRequirements(external, exampleConfigSchema);
  assert.equal(errors.length, 1, errors.join("; "));
  assert.match(errors[0], /input of service operation notes\.search does not compile/);
  const broken = variant((d) => { d.services.provides[0].input = { type: "object", properties: { q: { type: "nonsense" } } }; });
  assert.equal(validateRequirements(broken, exampleConfigSchema).length, 1);
});
