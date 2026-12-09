import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { readJson } from "./helpers.mjs";

const vectors = readJson("test-vectors/service-protocol/v1.json");
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function verifySignature(publicKeyHex, timestamp, body, signatureHex) {
  if (!/^[0-9a-f]{64}$/.test(publicKeyHex) || !/^[0-9a-f]{128}$/.test(signatureHex)) return false;
  const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(publicKeyHex, "hex")]), format: "der", type: "spki" });
  return verify(null, Buffer.from(timestamp + body, "utf8"), key, Buffer.from(signatureHex, "hex"));
}

/** service protocol v1 §3 obligations 1–2, as a provider with application id `ownAppId` applies them. */
function accept({ public_keys, timestamp, body, signature, now_sec }, toleranceSec, ownAppId) {
  if (!/^\d+$/.test(timestamp)) return false;
  if (Math.abs(now_sec - Number(timestamp)) > toleranceSec) return false;
  if (!public_keys.some((k) => verifySignature(k, timestamp, body, signature))) return false;
  const call = JSON.parse(body);
  return call.v === 1 && call.app_id === ownAppId;
}

test("vectors carry the TEST ONLY warning", () => {
  assert.match(vectors.WARNING, /TEST ONLY/);
  assert.match(vectors.test_keys.WARNING, /TEST ONLY/);
});

for (const v of vectors.vectors) {
  test(`vector ${v.name}: signature verifies and the body is a well-formed call (§1.2)`, () => {
    assert.ok(verifySignature(vectors.test_keys.public_key_hex, v.timestamp, v.body, v.signature));
    const call = JSON.parse(v.body);
    assert.equal(call.v, 1);
    assert.match(call.id, /^[A-Za-z0-9._:-]{1,256}$/);
    assert.equal(call.app_id, vectors.provider_app_id);
    assert.match(call.operation, /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/);
    assert.equal(typeof call.input, "object");
    assert.equal(typeof call.caller.service, "string");
    assert.match(call.actor.user_id, /^\d+$/);
    for (const k of ["guild_id", "channel_id"]) assert.ok(call.actor[k] === null || /^\d+$/.test(call.actor[k]));
    assert.ok(!Number.isNaN(Date.parse(call.sent_at)));
    assert.ok(Buffer.byteLength(v.body, "utf8") <= 64 * 1024);
  });
}

for (const c of vectors.verify_cases) {
  test(`verify case ${c.name} → ${c.expected}`, () => {
    assert.equal(accept(c, vectors.tolerance_sec, vectors.provider_app_id), c.expected);
  });
}
