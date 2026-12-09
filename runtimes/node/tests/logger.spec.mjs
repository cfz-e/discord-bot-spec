import assert from "node:assert/strict";
import { test } from "node:test";
import { createLogger } from "../src/index.mjs";
import { collectLogs } from "./helpers.mjs";

test("every registered secret is masked: short strings and numbers too, empty values ignored", () => {
  const logs = collectLogs();
  const log = createLogger({ write: logs.write });
  log.addSecret("pw1"); // shorter than 6 characters
  log.addSecret(987654); // a number
  log.addSecret(12345678901234567890n);
  log.addSecret("");
  log.addSecret("   ");
  log.addSecret(null);
  log.addSecret({ a: "object" });
  log.info("login with pw1 and pin 987654", { pin: 987654, text: "code 987654!", big: 12345678901234567890n, other: 42, pw: "xpw1x" });
  const line = logs.parsed()[0];
  assert.equal(line.msg, "login with [REDACTED] and pin [REDACTED]");
  assert.equal(line.fields.pin, "[REDACTED]");
  assert.equal(line.fields.text, "code [REDACTED]!");
  assert.equal(line.fields.big, "[REDACTED]");
  assert.equal(line.fields.other, 42);
  assert.equal(line.fields.pw, "x[REDACTED]x");
  // Empty and whitespace-only values were not registered: text stays readable.
  log.info("a b  c");
  assert.equal(logs.parsed()[1].msg, "a b  c");
  assert.equal(log.mask("object"), "object");
});

test("a value referenced twice is logged both times; only a real cycle becomes [cycle]", () => {
  const logs = collectLogs();
  const log = createLogger({ write: logs.write });
  const shared = { id: 7, tags: ["a", "b"] };
  const list = [1, 2];
  const bytes = new Uint8Array(3);
  log.info("shared", { before: shared, after: shared, lists: [list, list], nested: { again: shared }, b1: bytes, b2: bytes });
  const { fields } = logs.parsed()[0];
  assert.deepEqual(fields.before, { id: 7, tags: ["a", "b"] });
  assert.deepEqual(fields.after, fields.before);
  assert.deepEqual(fields.lists, [[1, 2], [1, 2]]);
  assert.deepEqual(fields.nested, { again: { id: 7, tags: ["a", "b"] } });
  assert.equal(fields.b1, "[3 bytes]");
  assert.equal(fields.b2, "[3 bytes]");

  const loop = { name: "loop", items: [] };
  loop.self = loop;
  loop.items.push(loop);
  log.info("cycle", { loop, sibling: loop });
  const cyclic = logs.parsed()[1].fields;
  assert.deepEqual(cyclic.loop, { name: "loop", items: ["[cycle]"], self: "[cycle]" });
  assert.deepEqual(cyclic.sibling, cyclic.loop);
});
