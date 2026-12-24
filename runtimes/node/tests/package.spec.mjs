import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { capabilityErrors, loadBotPackage, RuntimeError } from "../src/index.mjs";
import { baseRequirements, baseSchema, tempDir, writeBotPackage } from "./helpers.mjs";

const rejects = (fn, pattern) =>
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RuntimeError, `expected RuntimeError, got ${err}`);
    assert.match(err.message, pattern);
    return true;
  });

test("a valid package loads, with the migration contents and a release id", (t) => {
  const dir = writeBotPackage(tempDir(t), { migrations: { "0001_init.sql": "CREATE TABLE a (id TEXT PRIMARY KEY);\r\n" } });
  const bot = loadBotPackage(dir);
  assert.equal(bot.requirements.kind, "js-module");
  assert.equal(bot.migrations.length, 1);
  assert.equal(bot.migrations[0].name, "0001_init.sql");
  assert.match(bot.releaseId, /^[0-9a-f]{64}$/);
  assert.ok(bot.entryPath("main").endsWith("index.mjs"));
  rejects(() => bot.entryPath("bundle"), /no exports\["\.\/bundle"\]/);
});

test("refuses a package without the js-module exports entries", (t) => {
  const dir = writeBotPackage(tempDir(t), { packageJson: { name: "x", type: "module", exports: { ".": "./index.mjs" } } });
  rejects(() => loadBotPackage(dir), /requirements\.json/);
});

test("refuses an exports path that leaves the package", (t) => {
  const dir = writeBotPackage(tempDir(t), {
    packageJson: { name: "x", type: "module", exports: { ".": "./index.mjs", "./requirements.json": "../outside.json", "./config.schema.json": "./dist/config.schema.json" } },
  });
  rejects(() => loadBotPackage(dir), /plain string path/);
});

test("refuses requirements that fail the schema, naming the rule", (t) => {
  const req = baseRequirements();
  req.http.routes.push({ path: "/a/../b", methods: ["GET"] });
  const dir = writeBotPackage(tempDir(t), { requirements: req });
  rejects(() => loadBotPackage(dir), /requirements\.json/);
});

test("refuses gateway rules outside the CEL profile (deployer check)", (t) => {
  const req = baseRequirements();
  req.gateway.rules = [{ name: "re", events: ["MESSAGE_CREATE"], when: 'd.content.matches("^!")' }];
  const dir = writeBotPackage(tempDir(t), { requirements: req });
  rejects(() => loadBotPackage(dir), /gateway rule re/);
});

test("refuses a config schema with a misspelled annotation", (t) => {
  const schema = baseSchema();
  schema.properties.apiKey = { type: "string", "x-secrets": true };
  const dir = writeBotPackage(tempDir(t), { schema });
  rejects(() => loadBotPackage(dir), /config\.schema\.json/);
});

test("refuses gateway without a gateway.public_keys field (config-schema v1 §7.4)", (t) => {
  const schema = baseSchema();
  delete schema.properties.gateway;
  schema.required = schema.required.filter((r) => r !== "gateway");
  const dir = writeBotPackage(tempDir(t), { schema });
  rejects(() => loadBotPackage(dir), /gateway\.public_keys/);
});

test("refuses a migration whose content does not match its sha256", (t) => {
  const dir = writeBotPackage(tempDir(t), { migrations: { "0001_init.sql": "CREATE TABLE a (id TEXT);" } });
  writeFileSync(join(dir, "migrations", "0001_init.sql"), "CREATE TABLE b (id TEXT);");
  rejects(() => loadBotPackage(dir), /sha256/);
});

test("refuses a listed migration missing from the package", (t) => {
  const dir = writeBotPackage(tempDir(t), { migrationList: [{ name: "0001_init.sql", path: "migrations/0001_init.sql", sha256: "0".repeat(64) }] });
  rejects(() => loadBotPackage(dir), /missing from the package/);
});

test("capability check: gateway needs a bot token; limits are enforced", () => {
  const limits = { maxJobPayloadBytes: 1024 * 1024, maxTrackingDays: 365 };
  assert.deepEqual(capabilityErrors(baseRequirements(), { hasToken: true, limits }), []);
  assert.match(capabilityErrors(baseRequirements(), { hasToken: false, limits }).join(), /no bot token/);
  assert.match(capabilityErrors(baseRequirements(), { hasToken: true, limits: { ...limits, maxJobPayloadBytes: 10 } }).join(), /maxPayloadBytes/);
  assert.match(capabilityErrors(baseRequirements(), { hasToken: true, limits: { ...limits, maxTrackingDays: 7 } }).join(), /retention/);
  assert.match(capabilityErrors({ ...baseRequirements(), services: { calls: true } }, { hasToken: true, limits }).join(), /no service broker/);
  assert.match(capabilityErrors({ ...baseRequirements(), timers: { maxPending: 8 } }, { hasToken: true, limits }).join(), /timers/);
});

test("refuses a package whose main module is missing, before anything runs", (t) => {
  const dir = writeBotPackage(tempDir(t));
  rmSync(join(dir, "index.mjs"));
  rejects(() => loadBotPackage(dir), /exports\["\."\]: index\.mjs is not in the package/);
});

test("refuses an exports[\".\"] that names no module for Node", (t) => {
  const dir = writeBotPackage(tempDir(t), {
    packageJson: { name: "x", type: "module", exports: { ".": { types: "./index.d.ts" }, "./requirements.json": "./dist/requirements.json", "./config.schema.json": "./dist/config.schema.json" } },
  });
  rejects(() => loadBotPackage(dir), /exports\["\."\]/);
});
