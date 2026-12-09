// Writes test-vectors/service-protocol/v1.json. Signs with the published TEST ONLY key pair of the
// gateway protocol vectors (Ed25519 signatures are deterministic, so the output is reproducible).
// Every `expected` below is written by hand from spec/service-protocol/v1.md §1 and §3; the test
// only checks them. All ids are fake.
//
//   node scripts/gen-service-protocol-vectors.mjs
import { createPrivateKey, sign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const gateway = JSON.parse(readFileSync(new URL("test-vectors/gateway-protocol/v1.json", root), "utf8"));
const keys = gateway.test_keys;
const privateKey = createPrivateKey({ key: Buffer.from(keys.private_key_pkcs8_base64, "base64"), format: "der", type: "pkcs8" });
const signHex = (timestamp, body) => sign(null, Buffer.from(timestamp + body, "utf8"), privateKey).toString("hex");

const PROVIDER = "100000000000000001";
const NOW = 1765000000;
const TOLERANCE = 300;

const call = (over = {}) => ({
  v: 1,
  id: "call-0001",
  app_id: PROVIDER,
  operation: "notes.search",
  input: { query: "raid 時間", limit: 3 },
  caller: { service: "assistant" },
  actor: { user_id: "100000000000000040", guild_id: "100000000000000030", channel_id: "100000000000000010" },
  sent_at: "2025-12-06T05:46:39.000Z",
  ...over,
});

const vector = (name, body, timestamp = String(NOW)) => {
  const raw = JSON.stringify(body);
  return { name, body: raw, timestamp, signature: signHex(timestamp, raw) };
};

const vectors = [
  vector("read_call_in_guild", call()),
  vector("call_in_dm", call({ id: "call-0002", actor: { user_id: "100000000000000040", guild_id: null, channel_id: "100000000000000060" } })),
  vector("call_outside_any_channel", call({ id: "call-0003", operation: "notes.count", input: {}, actor: { user_id: "100000000000000040", guild_id: null, channel_id: null } })),
];

const base = vectors[0];
const tsOld = String(NOW - TOLERANCE);
const tsTooOld = String(NOW - TOLERANCE - 1);
const tsFuture = String(NOW + TOLERANCE + 1);
const wrongApp = JSON.stringify(call({ id: "call-0004", app_id: "100000000000000002" }));
const v2 = JSON.stringify(call({ id: "call-0005", v: 2 }));

const verify_cases = [
  { name: "valid", public_keys: [keys.public_key_hex], timestamp: base.timestamp, signature: base.signature, body: base.body, expected: true },
  { name: "key_rotation_second_key_matches", public_keys: [keys.wrong_public_key_hex, keys.public_key_hex], timestamp: base.timestamp, signature: base.signature, body: base.body, expected: true },
  { name: "timestamp_at_window_edge", note: "timestamp = now_sec - 300 (the window includes its edge)", public_keys: [keys.public_key_hex], timestamp: tsOld, signature: signHex(tsOld, base.body), body: base.body, expected: true },
  { name: "timestamp_too_old", public_keys: [keys.public_key_hex], timestamp: tsTooOld, signature: signHex(tsTooOld, base.body), body: base.body, expected: false },
  { name: "timestamp_in_the_future", public_keys: [keys.public_key_hex], timestamp: tsFuture, signature: signHex(tsFuture, base.body), body: base.body, expected: false },
  { name: "timestamp_not_decimal", public_keys: [keys.public_key_hex], timestamp: "1765000000.0", signature: signHex("1765000000.0", base.body), body: base.body, expected: false },
  { name: "wrong_key", public_keys: [keys.wrong_public_key_hex], timestamp: base.timestamp, signature: base.signature, body: base.body, expected: false },
  { name: "body_re_serialized", note: "same JSON value, different bytes (pretty-printed): the signature covers the raw bytes", public_keys: [keys.public_key_hex], timestamp: base.timestamp, signature: base.signature, body: JSON.stringify(JSON.parse(base.body), null, 2), expected: false },
  { name: "input_changed", public_keys: [keys.public_key_hex], timestamp: base.timestamp, signature: base.signature, body: base.body.replace('"limit":3', '"limit":20'), expected: false },
  { name: "other_provider_app_id", note: "valid signature, but app_id is not the provider's own (§3 obligation 2)", public_keys: [keys.public_key_hex], timestamp: base.timestamp, signature: signHex(base.timestamp, wrongApp), body: wrongApp, expected: false },
  { name: "unknown_version", note: "valid signature, but v is not 1 (§3 obligation 2)", public_keys: [keys.public_key_hex], timestamp: base.timestamp, signature: signHex(base.timestamp, v2), body: v2, expected: false },
];

const out = {
  WARNING: gateway.WARNING,
  protocol: "Service call protocol v1",
  spec: "spec/service-protocol/v1.md",
  algorithm: "Ed25519",
  signed_message: "UTF-8(timestamp + body)",
  headers: { timestamp: "X-Service-Timestamp", signature: "X-Service-Signature-Ed25519", call_id: "X-Service-Call-Id" },
  signature_encoding: gateway.signature_encoding,
  public_key_encoding: gateway.public_key_encoding,
  private_key_encoding: gateway.private_key_encoding,
  tolerance_sec: TOLERANCE,
  now_sec: NOW,
  provider_app_id: PROVIDER,
  test_keys: keys,
  vectors,
  verify_cases: verify_cases.map((c) => ({ ...c, now_sec: NOW })),
};

mkdirSync(new URL("test-vectors/service-protocol/", root), { recursive: true });
writeFileSync(new URL("test-vectors/service-protocol/v1.json", root), JSON.stringify(out, null, 2) + "\n");
