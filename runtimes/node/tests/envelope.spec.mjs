import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, verify } from "node:crypto";
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildBody, createSigner, eventId, loadOrCreateSigningKey, rawMember } from "../src/index.mjs";
import { readVector, tempDir } from "./helpers.mjs";

const vectors = readVector("gateway-protocol");
const testKey = createPrivateKey({ key: Buffer.from(vectors.test_keys.private_key_pkcs8_base64, "base64"), format: "der", type: "pkcs8" });

function verifyHex(publicKeyHex, timestamp, body, signatureHex) {
  // Raw 32-byte Ed25519 public key -> SPKI DER.
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicKeyHex, "hex")]);
  return verify(null, Buffer.from(timestamp + body, "utf8"), createPublicKey({ key: spki, format: "der", type: "spki" }), Buffer.from(signatureHex, "hex"));
}

test("event ids follow gateway protocol v1 §3 (test vectors)", () => {
  for (const v of vectors.vectors) {
    assert.equal(eventId(v.envelope.app_id, v.type, v.envelope.data, { sessionId: v.session_id ?? null, seq: v.envelope.seq }), v.expected_event_id, v.name);
  }
});

test("session-based ids need a session and a sequence number", () => {
  for (const t of ["GUILD_MEMBER_ADD", "MESSAGE_REACTION_ADD", "MESSAGE_REACTION_REMOVE"]) {
    assert.equal(eventId("1", t, { guild_id: "2" }), null, t);
    assert.equal(eventId("1", t, { guild_id: "2" }, { sessionId: "s", seq: null }), null, t);
    assert.equal(eventId("1", t, { guild_id: "2" }, { sessionId: "s", seq: -1 }), null, t);
    assert.match(eventId("1", t, { guild_id: "2" }, { sessionId: "s", seq: 7 }), new RegExp(`^1:${t}:[0-9a-f]{16}:7$`));
  }
  // Another session gives another id for the same seq.
  assert.notEqual(eventId("1", "MESSAGE_REACTION_ADD", {}, { sessionId: "a", seq: 1 }), eventId("1", "MESSAGE_REACTION_ADD", {}, { sessionId: "b", seq: 1 }));
});

test("bodies and signatures reproduce the test vectors exactly", () => {
  const signer = createSigner(testKey);
  assert.equal(signer.publicKeyHex, vectors.test_keys.public_key_hex);
  for (const v of vectors.vectors) {
    const e = v.envelope;
    const body = buildBody({ id: e.id, appId: e.app_id, type: e.type, reason: e.reason, seq: e.seq, receivedAt: e.received_at, rawData: JSON.stringify(e.data) });
    assert.equal(body, v.body, v.name);
    const { timestamp, signature } = signer.sign(body, Number(v.timestamp) * 1000 + 999);
    assert.equal(timestamp, v.timestamp);
    assert.equal(signature, v.signature, v.name);
    assert.equal(verifyHex(vectors.test_keys.public_key_hex, timestamp, body, signature), true);
  }
});

test("event ids refuse what §3 cannot derive", () => {
  assert.equal(eventId("1", "MESSAGE_CREATE", { id: "abc" }), null);
  assert.equal(eventId("1", "MESSAGE_UPDATE", { id: "2", edited_timestamp: null }), null);
  assert.equal(eventId("1", "MESSAGE_DELETE_BULK", { channel_id: "3", ids: [] }), null);
  assert.equal(eventId("1", "MESSAGE_DELETE_BULK", { channel_id: "3", ids: ["1", "x"] }), null);
  assert.equal(eventId("1", "GUILD_CREATE", { id: "2" }), null);
  assert.equal(eventId("1", "MESSAGE_UPDATE", { id: "2", edited_timestamp: "x".repeat(300) }), null);
});

test("rawMember returns the d member byte for byte", () => {
  const frame = '{"t":"MESSAGE_CREATE","s":7,"op":0,"d":{"id":"1","n":1.0,"big":123456789012345678901,"s":"a\\"}b","arr":[{"x":"]"}]}}';
  assert.equal(rawMember(frame, "d"), '{"id":"1","n":1.0,"big":123456789012345678901,"s":"a\\"}b","arr":[{"x":"]"}]}');
  assert.equal(rawMember(' { "d" : [1, 2] , "e": null } ', "d"), "[1, 2]");
  assert.equal(rawMember('{"d":1,"d":{"a":2}}', "d"), '{"a":2}');
  assert.equal(rawMember('{"x":1}', "d"), null);
  assert.equal(rawMember("not json", "d"), null);
});

test("the signing key is generated once, kept with mode 0600, and the test key is refused", (t) => {
  const dir = tempDir(t, "key");
  const file = join(dir, "secrets", "key.pem");
  const a = loadOrCreateSigningKey(file);
  const b = loadOrCreateSigningKey(file);
  assert.equal(a.publicKeyHex, b.publicKeyHex);
  assert.match(a.publicKeyHex, /^[0-9a-f]{64}$/);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  const testFile = join(dir, "test.pem");
  writeFileSync(testFile, testKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 }); // private, as a key must be
  assert.throws(() => loadOrCreateSigningKey(testFile, { forbiddenPublicKeys: [vectors.test_keys.public_key_hex] }), /TEST ONLY/);
});

test("an existing signing key whose mode is wider than 0600 is refused on POSIX", (t) => {
  const dir = tempDir(t, "key-mode");
  const file = join(dir, "key.pem");
  loadOrCreateSigningKey(file);
  const stat = (mode) => () => ({ mode: 0o100000 | mode });
  assert.throws(() => loadOrCreateSigningKey(file, { fileMode: { platform: "linux", stat: stat(0o644) } }), /mode 0644, wider than 0600/);
  assert.throws(() => loadOrCreateSigningKey(file, { fileMode: { platform: "linux", stat: stat(0o640) } }), /wider than 0600/);
  assert.ok(loadOrCreateSigningKey(file, { fileMode: { platform: "linux", stat: stat(0o600) } }).publicKeyHex);
  assert.ok(loadOrCreateSigningKey(file, { fileMode: { platform: "linux", stat: stat(0o400) } }).publicKeyHex);
  // Windows has no POSIX mode bits.
  assert.ok(loadOrCreateSigningKey(file, { fileMode: { platform: "win32", stat: stat(0o666) } }).publicKeyHex);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
});
