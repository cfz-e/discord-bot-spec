import assert from "node:assert/strict";
import { test } from "node:test";
import { createBackground } from "../src/background.mjs";
import { createLogger } from "../src/index.mjs";
import { collectLogs, createFakeTimers, flush } from "./helpers.mjs";

function setup(graceMs = 30_000) {
  const logs = collectLogs();
  const fake = createFakeTimers();
  const bg = createBackground({ log: createLogger({ write: logs.write, level: "debug" }), timers: fake.timers, graceMs });
  return { bg, logs, fake };
}

test("§3.3 waitUntil: work keeps running after the caller returns and is tracked until it settles", async () => {
  const { bg } = setup();
  let release;
  bg.context().waitUntil(new Promise((r) => (release = r)));
  assert.equal(bg.pending, 1);
  release();
  await flush();
  assert.equal(bg.pending, 0);
});

test("§3.3 waitUntil: a rejection is logged, never thrown; non-promises are accepted", async () => {
  const { bg, logs } = setup();
  const ctx = bg.context();
  assert.doesNotThrow(() => ctx.waitUntil(Promise.reject(new Error("boom"))));
  assert.doesNotThrow(() => ctx.waitUntil(42));
  assert.doesNotThrow(() => ctx.waitUntil(undefined));
  await flush();
  assert.equal(bg.pending, 0);
  assert.match(logs.text(), /background work failed/);
  assert.match(logs.text(), /boom/);
});

test("drain waits for running work, then ignores new work", async () => {
  const { bg } = setup();
  let release;
  bg.context().waitUntil(new Promise((r) => (release = r)));
  let drained = false;
  const d = bg.drain().then(() => (drained = true));
  await flush();
  assert.equal(drained, false);
  release();
  await d;
  assert.equal(drained, true);
  bg.context().waitUntil(new Promise(() => {}));
  assert.equal(bg.pending, 0);
});

test("drain gives up after graceMs and logs what was abandoned", async () => {
  const { bg, logs, fake } = setup(1_000);
  bg.context().waitUntil(new Promise(() => {}));
  let drained = false;
  const d = bg.drain().then(() => (drained = true));
  await fake.advance(999);
  assert.equal(drained, false);
  await fake.advance(1);
  await d;
  assert.match(logs.text(), /abandoned/);
});
