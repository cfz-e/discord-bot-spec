import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";
import { readJson } from "./helpers.mjs";

const vectors = readJson("test-vectors/gateway-protocol/v1.json");
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function verifySignature(publicKeyHex, timestamp, body, signatureHex) {
  if (!/^[0-9a-f]{64}$/.test(publicKeyHex) || !/^[0-9a-f]{128}$/.test(signatureHex)) return false;
  const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(publicKeyHex, "hex")]), format: "der", type: "spki" });
  return verify(null, Buffer.from(timestamp + body, "utf8"), key, Buffer.from(signatureHex, "hex"));
}

/** gateway protocol v1 §1.1 and §4.1: any configured key verifies, and |now - ts| <= tolerance. */
function accept({ public_keys, timestamp, body, signature, now_sec }, toleranceSec) {
  if (!/^\d+$/.test(timestamp)) return false;
  if (Math.abs(now_sec - Number(timestamp)) > toleranceSec) return false;
  return public_keys.some((k) => verifySignature(k, timestamp, body, signature));
}

/** gateway protocol v1 §3. */
function eventId(env) {
  const { app_id, type, data } = env;
  switch (type) {
    case "MESSAGE_CREATE":
    case "MESSAGE_DELETE":
      return `${app_id}:${type}:${data.id}`;
    case "MESSAGE_UPDATE":
      return `${app_id}:${type}:${data.id}:${data.edited_timestamp}`;
    case "MESSAGE_DELETE_BULK": {
      const ids = [...data.ids].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0)).join(",");
      return `${app_id}:${type}:${data.channel_id}:${createHash("sha256").update(ids).digest("hex")}`;
    }
    case "THREAD_DELETE":
      return `${app_id}:${type}:${data.id}`;
    default:
      throw new Error(`unknown type ${type}`);
  }
}

test("file is marked TEST ONLY", () => {
  assert.match(vectors.WARNING, /TEST ONLY/);
  assert.match(vectors.test_keys.WARNING, /TEST ONLY/);
});

for (const v of vectors.vectors) {
  test(`vector ${v.name}: signature, body and event id`, () => {
    assert.ok(verifySignature(vectors.test_keys.public_key_hex, v.timestamp, v.body, v.signature), "valid signature");
    assert.equal(verifySignature(vectors.test_keys.wrong_public_key_hex, v.timestamp, v.body, v.signature), false, "wrong key fails");
    assert.deepEqual(JSON.parse(v.body), v.envelope);
    assert.equal(v.envelope.v, 1);
    assert.equal(v.envelope.type, v.type);
    assert.equal(eventId(v.envelope), v.expected_event_id);
    assert.equal(v.envelope.id, v.expected_event_id);
    if (v.bulk_hash_input !== undefined) {
      assert.equal(v.expected_event_id.split(":").pop(), createHash("sha256").update(v.bulk_hash_input).digest("hex"));
    }
  });
}

for (const c of vectors.verify_cases) {
  test(`verify case ${c.name} → ${c.expected}`, () => {
    assert.equal(accept(c, vectors.tolerance_sec), c.expected);
  });
}
