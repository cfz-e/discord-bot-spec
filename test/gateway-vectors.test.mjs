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

const SESSION_TYPES = new Set(["GUILD_MEMBER_ADD", "MESSAGE_REACTION_ADD", "MESSAGE_REACTION_REMOVE"]);

/** gateway protocol v1 §3, as the forwarder derives it (`sessionId` from READY). */
function eventId(env, sessionId) {
  const { app_id, type, data } = env;
  switch (type) {
    case "GUILD_MEMBER_ADD":
    case "MESSAGE_REACTION_ADD":
    case "MESSAGE_REACTION_REMOVE": {
      if (typeof sessionId !== "string" || !Number.isInteger(env.seq)) throw new Error(`${type} needs a session id and a seq`);
      return `${app_id}:${type}:${createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 16)}:${env.seq}`;
    }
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

/** gateway protocol v1 §3: what a bot checks for a session-based id (it cannot recompute `session`). */
function sessionIdForm({ id, app_id, type, seq }) {
  if (!Number.isInteger(seq)) return false;
  const prefix = `${app_id}:${type}:`;
  const suffix = `:${seq}`;
  if (!id.startsWith(prefix) || !id.endsWith(suffix)) return false;
  return /^[0-9a-f]{16}$/.test(id.slice(prefix.length, id.length - suffix.length));
}

test("session-based ids: add, remove and add again of the same reaction get different ids", () => {
  const ids = vectors.vectors.filter((v) => v.type.startsWith("MESSAGE_REACTION_")).map((v) => v.expected_event_id);
  assert.ok(ids.length >= 3);
  assert.equal(new Set(ids).size, ids.length);
});

test("session-based ids: the bot-side form check rejects malformed ids", () => {
  const base = vectors.vectors.find((v) => v.type === "MESSAGE_REACTION_ADD").envelope;
  const [app, type, session, seq] = base.id.split(":");
  assert.ok(sessionIdForm(base));
  assert.equal(sessionIdForm({ ...base, id: `${app}:${type}:${session.toUpperCase()}:${seq}` }), false, "upper-case hex");
  assert.equal(sessionIdForm({ ...base, id: `${app}:${type}:${session.slice(1)}:${seq}` }), false, "15 characters");
  assert.equal(sessionIdForm({ ...base, id: `${app}:${type}:${session}:${Number(seq) + 1}` }), false, "seq differs from the envelope");
  assert.equal(sessionIdForm({ ...base, id: `${app}:MESSAGE_REACTION_REMOVE:${session}:${seq}` }), false, "type differs from the envelope");
  assert.equal(sessionIdForm({ ...base, seq: null }), false, "seq is null");
});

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
    assert.equal(eventId(v.envelope, v.session_id), v.expected_event_id);
    if (SESSION_TYPES.has(v.type)) assert.ok(sessionIdForm(v.envelope), "bot-side form check (§3, §4 obligation 3)");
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
