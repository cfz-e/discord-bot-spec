// Gateway protocol v1 §1–§3: deterministic event ids, the request body, and Ed25519 signing.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { RuntimeError, assertPrivateFile, isSnowflake, sha256hex } from "../util.mjs";

/**
 * gateway protocol v1 §3. Returns null when the event lacks what the id needs. The session-based
 * types need `sessionId` (the `session_id` of the READY that started the Gateway session) and
 * `seq` (the dispatch's `s`, which the envelope's `seq` then carries).
 */
export function eventId(appId, t, d, { sessionId = null, seq = null } = {}) {
  if (d === null || typeof d !== "object") return null;
  let id = null;
  switch (t) {
    case "GUILD_MEMBER_ADD":
    case "MESSAGE_REACTION_ADD":
    case "MESSAGE_REACTION_REMOVE":
      if (typeof sessionId === "string" && sessionId !== "" && Number.isSafeInteger(seq) && seq >= 0) {
        id = `${appId}:${t}:${sha256hex(sessionId).slice(0, 16)}:${seq}`;
      }
      break;
    case "MESSAGE_CREATE":
    case "MESSAGE_DELETE":
    case "THREAD_DELETE":
      if (isSnowflake(d.id)) id = `${appId}:${t}:${d.id}`;
      break;
    case "MESSAGE_UPDATE":
      // Discord's original edited_timestamp string, not normalized.
      if (isSnowflake(d.id) && typeof d.edited_timestamp === "string") id = `${appId}:${t}:${d.id}:${d.edited_timestamp}`;
      break;
    case "MESSAGE_DELETE_BULK":
      if (isSnowflake(d.channel_id) && Array.isArray(d.ids) && d.ids.length > 0 && d.ids.every(isSnowflake)) {
        // ids sorted numerically ascending, joined with "," (BigInt: snowflakes exceed 2^53).
        const sorted = [...d.ids].sort((a, b) => {
          const x = BigInt(a);
          const y = BigInt(b);
          return x < y ? -1 : x > y ? 1 : 0;
        });
        id = `${appId}:${t}:${d.channel_id}:${sha256hex(sorted.join(","))}`;
      }
      break;
    default:
      return null;
  }
  // §1.2: 1–256 characters.
  return id !== null && id.length <= 256 ? id : null;
}

/**
 * The request body (§1.2). `rawData` is the `d` of the dispatch exactly as received (JSON text),
 * so `data` is forwarded as-is, without re-serialization changing numbers or key order.
 */
export function buildBody({ id, appId, type, reason, seq, receivedAt, rawData }) {
  const s = Number.isSafeInteger(seq) ? seq : null;
  return `{"v":1,"id":${JSON.stringify(id)},"app_id":${JSON.stringify(appId)},"type":${JSON.stringify(type)},"reason":${JSON.stringify(reason)},"seq":${s},"received_at":${JSON.stringify(receivedAt)},"data":${rawData}}`;
}

/** Lowercase hex of the 32-byte raw Ed25519 public key (§1.1). */
export function rawPublicKeyHex(key) {
  const pub = key.type === "private" ? createPublicKey(key) : key;
  return Buffer.from(pub.export({ format: "jwk" }).x, "base64url").toString("hex");
}

/** Signs `body` at time `nowMs`: a new timestamp and signature on every attempt (§1.1). */
export function createSigner(privateKey) {
  if (privateKey.asymmetricKeyType !== "ed25519") throw new RuntimeError("the gateway signing key is not an Ed25519 key");
  const publicKeyHex = rawPublicKeyHex(privateKey);
  return {
    publicKeyHex,
    sign(body, nowMs) {
      const timestamp = String(Math.floor(nowMs / 1000));
      const signature = sign(null, Buffer.from(timestamp + body, "utf8"), privateKey).toString("hex");
      return { timestamp, signature };
    },
  };
}

/**
 * The forwarder's signing key (js-module v1 §5): generated once with a CSPRNG and kept in the data
 * directory with mode 0600 (an existing file with a wider mode is refused on POSIX), never a key
 * from the test vectors.
 */
export function loadOrCreateSigningKey(file, { forbiddenPublicKeys = [], fileMode } = {}) {
  let key;
  if (existsSync(file)) {
    assertPrivateFile(file, fileMode);
    try {
      key = createPrivateKey(readFileSync(file, "utf8"));
    } catch {
      throw new RuntimeError(`${file} is not a readable private key`);
    }
  } else {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const pair = generateKeyPairSync("ed25519");
    writeFileSync(file, pair.privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600, flag: "wx" });
    chmodSync(file, 0o600);
    key = pair.privateKey;
  }
  const signer = createSigner(key);
  if (forbiddenPublicKeys.includes(signer.publicKeyHex)) throw new RuntimeError(`${file} holds the published TEST ONLY key of the gateway protocol test vectors; delete it so a new key is generated`);
  return signer;
}

/**
 * The raw JSON text of the top-level member `key` of a JSON object text (the last one if repeated,
 * as JSON.parse does), or null. Used to forward `d` byte for byte.
 */
export function rawMember(text, key) {
  let i = 0;
  const n = text.length;
  const ws = () => {
    while (i < n && (text[i] === " " || text[i] === "\n" || text[i] === "\r" || text[i] === "\t")) i++;
  };
  const skipString = () => {
    const start = i;
    i++; // opening quote
    while (i < n) {
      const c = text[i];
      if (c === "\\") i += 2;
      else if (c === '"') {
        i++;
        return text.slice(start, i);
      } else i++;
    }
    throw new Error("unterminated string");
  };
  const skipValue = () => {
    ws();
    const c = text[i];
    if (c === '"') return void skipString();
    if (c === "{" || c === "[") {
      let depth = 0;
      while (i < n) {
        const ch = text[i];
        if (ch === '"') {
          skipString();
          continue;
        }
        if (ch === "{" || ch === "[") depth++;
        else if (ch === "}" || ch === "]") {
          depth--;
          if (depth === 0) {
            i++;
            return;
          }
        }
        i++;
      }
      throw new Error("unterminated value");
    }
    while (i < n && text[i] !== "," && text[i] !== "}" && text[i] !== "]") i++;
  };
  try {
    ws();
    if (text[i] !== "{") return null;
    i++;
    let found = null;
    for (;;) {
      ws();
      if (text[i] === "}") return found;
      if (text[i] !== '"') return null;
      const name = JSON.parse(skipString());
      ws();
      if (text[i] !== ":") return null;
      i++;
      ws();
      const start = i;
      skipValue();
      if (name === key) found = text.slice(start, i).trim();
      ws();
      if (text[i] === ",") {
        i++;
        continue;
      }
      if (text[i] === "}") return found;
      return null;
    }
  } catch {
    return null;
  }
}
