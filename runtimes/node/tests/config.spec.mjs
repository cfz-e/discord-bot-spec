import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { assembleConfig, collectAnnotations, generatedStore, RuntimeError, secretEnvName, validateConfig } from "../src/index.mjs";
import { APP_ID, baseSchema, TOKEN, VERIFY_KEY, tempDir } from "./helpers.mjs";

const PUBLIC_KEY = "b".repeat(64);
const sources = {
  "discord.application.id": APP_ID,
  "discord.application.verify_key": VERIFY_KEY,
  "discord.bot_token": TOKEN,
  "discord.oauth.redirect_uri": "https://bot.example.test/oauth/callback",
  "deployment.public_url": "https://bot.example.test",
  "gateway.public_keys": [PUBLIC_KEY],
};

test("secret environment variable names", () => {
  assert.equal(secretEnvName(["discord", "oauthClientSecret"]), "BOT_SECRET_DISCORD__OAUTH_CLIENT_SECRET");
  assert.equal(secretEnvName(["apiKey"]), "BOT_SECRET_API_KEY");
  assert.equal(secretEnvName(["open-ai", "key2Value"]), "BOT_SECRET_OPEN_AI__KEY2_VALUE");
});

test("annotations are collected through properties / items / additionalProperties", () => {
  const ann = collectAnnotations(baseSchema());
  const secretPtrs = ann.secrets.map((s) => s.path.join("."));
  assert.ok(secretPtrs.includes("discord.botToken"));
  assert.ok(secretPtrs.includes("webhooks.*"));
  assert.deepEqual(ann.generate.map((g) => g.path.join(".")).sort(), ["masterKeys", "sessionSecret"]);
  assert.equal(ann.platform.length, 6);
});

test("assembles platform-filled, environment secrets and generated values, and validates", (t) => {
  const dir = tempDir(t);
  const store = generatedStore(join(dir, "secrets", "generated.json"));
  const env = { BOT_SECRET_API_KEY: "api-key-value-123", BOT_SECRET_DISCORD__OAUTH_CLIENT_SECRET: "client-secret-xyz" };
  const { config, secretValues, generatedNow } = assembleConfig({ schema: baseSchema(), operatorConfig: { greeting: "hello" }, env, sources, store });
  assert.equal(config.discord.applicationId, APP_ID);
  assert.equal(config.discord.publicKey, VERIFY_KEY);
  assert.equal(config.discord.botToken, TOKEN);
  assert.equal(config.discord.oauthRedirectUri, "https://bot.example.test/oauth/callback");
  assert.equal(config.discord.oauthClientSecret, "client-secret-xyz");
  assert.equal(config.publicBaseUrl, "https://bot.example.test");
  assert.deepEqual(config.gateway.publicKeys, [PUBLIC_KEY]);
  assert.equal(config.apiKey, "api-key-value-123");
  assert.equal(config.greeting, "hello");
  assert.equal(config.masterKeys.length, 1);
  assert.equal(config.masterKeys[0].version, 1);
  assert.match(config.masterKeys[0].key, /^[A-Za-z0-9+/]{43}=$/);
  assert.match(config.sessionSecret, /^[A-Za-z0-9+/]{43}=$/);
  assert.deepEqual(generatedNow.sort(), ["/masterKeys", "/sessionSecret"]);
  // Defaults are not copied in (config-schema v1 §2 rule 6).
  assert.equal(Object.hasOwn(config, "mustThrow"), false);
  for (const s of [TOKEN, "api-key-value-123", "client-secret-xyz", config.sessionSecret, config.masterKeys[0].key]) assert.ok(secretValues.includes(s), "secret registered for masking");
  validateConfig(baseSchema(), config);

  // The generated values are persisted with mode 0600 and reused on the next start (§4).
  assert.ok(existsSync(store.file));
  if (process.platform !== "win32") assert.equal(statSync(store.file).mode & 0o777, 0o600);
  const again = assembleConfig({ schema: baseSchema(), operatorConfig: {}, env, sources, store });
  assert.deepEqual(again.config.masterKeys, config.masterKeys);
  assert.equal(again.config.sessionSecret, config.sessionSecret);
  assert.deepEqual(again.generatedNow, []);
});

test("the operator must not set a value the runtime fills (§5)", () => {
  assert.throws(
    () => assembleConfig({ schema: baseSchema(), operatorConfig: { publicBaseUrl: "https://elsewhere.test" }, sources }),
    (err) => err instanceof RuntimeError && /\/publicBaseUrl is filled by the runtime/.test(err.message),
  );
});

test("a platform-filled value the runtime cannot fill is an ordinary field", () => {
  const { config } = assembleConfig({ schema: baseSchema(), operatorConfig: { discord: { publicKey: VERIFY_KEY } }, sources: { ...sources, "discord.application.verify_key": undefined } });
  assert.equal(config.discord.publicKey, VERIFY_KEY);
});

test("a secret in both the file and the environment is refused", () => {
  assert.throws(() => assembleConfig({ schema: baseSchema(), operatorConfig: { apiKey: "from-file-123" }, env: { BOT_SECRET_API_KEY: "from-env-123" }, sources }), /set both/);
});

test("non-string secrets from the environment are JSON", () => {
  const schema = baseSchema();
  schema.properties.keys = { type: "array", "x-secret": true, items: { type: "string" } };
  const { config } = assembleConfig({ schema, env: { BOT_SECRET_KEYS: '["k1-value","k2-value"]' }, sources });
  assert.deepEqual(config.keys, ["k1-value", "k2-value"]);
  assert.throws(() => assembleConfig({ schema, env: { BOT_SECRET_KEYS: "not json" }, sources }), (err) => /must contain JSON/.test(err.message) && !err.message.includes("not json"));
});

test("an operator-supplied value replaces generation", () => {
  const key = { version: 3, key: `${"A".repeat(43)}=` };
  const { config, generatedNow } = assembleConfig({ schema: baseSchema(), operatorConfig: { masterKeys: [key] }, sources });
  assert.deepEqual(config.masterKeys, [key]);
  assert.deepEqual(generatedNow, ["/sessionSecret"]);
});

test("no generation on an upgrade that moved a generated field (§4)", (t) => {
  const dir = tempDir(t);
  const store = generatedStore(join(dir, "generated.json"));
  assembleConfig({ schema: baseSchema(), sources, store });
  const renamed = baseSchema();
  renamed.properties.encryptionKeys = renamed.properties.masterKeys;
  delete renamed.properties.masterKeys;
  renamed.required = renamed.required.map((r) => (r === "masterKeys" ? "encryptionKeys" : r));
  assert.throws(() => assembleConfig({ schema: renamed, sources, store }), (err) => /\/encryptionKeys needs a generated value/.test(err.message) && /\/masterKeys/.test(err.message));
  // The store is unchanged.
  const values = JSON.parse(readFileSync(store.file, "utf8")).values;
  assert.ok("/masterKeys" in values);
  assert.equal("/encryptionKeys" in values, false);
});

test("validation errors at secret locations never show the value", () => {
  const { config } = assembleConfig({ schema: baseSchema(), operatorConfig: { apiKey: "short", webhooks: { a: 12345 } }, sources });
  assert.throws(
    () => validateConfig(baseSchema(), config),
    (err) => {
      assert.match(err.message, /\/apiKey failed minLength \(secret value not shown\)/);
      assert.match(err.message, /\/webhooks\/a failed type \(secret value not shown\)/);
      assert.equal(err.message.includes("short"), false);
      return true;
    },
  );
});

test("missing required operator fields are reported by name", () => {
  const { config } = assembleConfig({ schema: baseSchema(), sources });
  assert.throws(() => validateConfig(baseSchema(), config), /apiKey/);
});

test("a corrupt generated store is reported, not regenerated", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "generated.json");
  writeFileSync(file, "{nope", { mode: 0o600 }); // secret files must be private (POSIX)
  assert.throws(() => assembleConfig({ schema: baseSchema(), operatorConfig: { apiKey: "x".repeat(10) }, sources, store: generatedStore(file) }), /not valid JSON/);
});

test("a generated store whose mode is wider than 0600 is refused on POSIX; numeric secrets are listed for masking", (t) => {
  const dir = tempDir(t, "gen-mode");
  const file = join(dir, "generated.json");
  writeFileSync(file, JSON.stringify({ v: 1, values: {} }));
  const stat = (mode) => () => ({ mode: 0o100000 | mode });
  assert.throws(() => generatedStore(file, { fileMode: { platform: "darwin", stat: stat(0o604) } }).load(), /mode 0604, wider than 0600/);
  assert.deepEqual(generatedStore(file, { fileMode: { platform: "darwin", stat: stat(0o600) } }).load(), {});
  assert.deepEqual(generatedStore(file, { fileMode: { platform: "win32", stat: stat(0o666) } }).load(), {});

  const schema = { type: "object", properties: { pin: { type: "integer", "x-secret": true } } };
  const { secretValues } = assembleConfig({ schema, operatorConfig: { pin: 4242 }, sources: {} });
  assert.deepEqual(secretValues, [4242]);
});

test("the version of a versioned key is not a secret; its key is, and so is any other number at a secret location", () => {
  const { config, secretValues } = assembleConfig({ schema: baseSchema(), operatorConfig: {}, sources });
  assert.equal(config.masterKeys[0].version, 1);
  assert.ok(secretValues.includes(config.masterKeys[0].key));
  assert.equal(secretValues.includes(1), false);

  // Also for rotated keys the operator supplied, and under a secret object that holds other numbers.
  const schema = { type: "object", properties: { vault: { type: "object", "x-secret": true, properties: { pin: { type: "integer" }, keys: { type: "array", "x-secret": true, "x-generate": "versioned-key-32" } } } } };
  const keys = [{ version: 2, key: "key-two" }, { version: 1, key: "key-one" }];
  const nested = assembleConfig({ schema, operatorConfig: { vault: { pin: 4242, keys } } });
  assert.deepEqual([...new Set(nested.secretValues)].sort(), [4242, "key-one", "key-two"].sort());
});
