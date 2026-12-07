import assert from "node:assert/strict";
import { test } from "node:test";
import { createLogger, createScheduler, cronMatches, nextCronTime, parseCron } from "../src/index.mjs";
import { collectLogs, createFakeTimers, flush } from "./helpers.mjs";

const at = (s) => Date.parse(s);
const next = (expr, from) => new Date(nextCronTime(parseCron(expr), at(from))).toISOString();

test("field grammar: lists, ranges, steps; invalid expressions throw", () => {
  const c = parseCron("0,30 9-17/4 */10 1-12 1-5");
  assert.deepEqual([...c.minute], [0, 30]);
  assert.deepEqual([...c.hour], [9, 13, 17]);
  assert.deepEqual([...c.dom], [1, 11, 21, 31]);
  assert.equal(c.month.size, 12);
  assert.deepEqual([...c.dow], [1, 2, 3, 4, 5]);
  assert.deepEqual([...parseCron("5/20 * * * *").minute], [5, 25, 45]);
  for (const bad of ["* * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 7", "5-1 * * * *", "*/0 * * * *", "* * * * MON", "*  * * * *"]) {
    assert.throws(() => parseCron(bad), Error, bad);
  }
});

test("matching is in UTC", () => {
  const c = parseCron("0 0 * * *");
  assert.equal(cronMatches(c, at("2026-03-01T00:00:30Z")), true);
  assert.equal(cronMatches(c, at("2026-03-01T00:01:00Z")), false);
  assert.equal(cronMatches(c, at("2026-03-01T08:00:00+08:00")), true);
});

test("day-of-month and day-of-week: either matches when both are restricted", () => {
  // 2026-12-08 is a Tuesday.
  const both = parseCron("0 12 1 * 2");
  assert.equal(cronMatches(both, at("2026-12-08T12:00:00Z")), true); // Tuesday
  assert.equal(cronMatches(both, at("2026-12-01T12:00:00Z")), true); // the 1st (also a Tuesday)
  assert.equal(cronMatches(both, at("2026-12-02T12:00:00Z")), false);
  assert.equal(cronMatches(both, at("2027-01-01T12:00:00Z")), true); // the 1st, a Friday
  const domOnly = parseCron("0 12 1 * *");
  assert.equal(cronMatches(domOnly, at("2026-12-08T12:00:00Z")), false);
  const dowOnly = parseCron("0 12 * * 2");
  assert.equal(cronMatches(dowOnly, at("2026-12-01T12:00:00Z")), true);
  assert.equal(cronMatches(dowOnly, at("2027-01-01T12:00:00Z")), false);
  // "*/1" restricts the field in the sense of the spec ("neither is *").
  const stepDow = parseCron("0 12 1 * */1");
  assert.equal(cronMatches(stepDow, at("2026-12-02T12:00:00Z")), true);
});

test("next run time", () => {
  assert.equal(next("0 * * * *", "2026-12-08T10:15:00Z"), "2026-12-08T11:00:00.000Z");
  assert.equal(next("0 * * * *", "2026-12-08T11:00:00Z"), "2026-12-08T12:00:00.000Z"); // strictly after
  assert.equal(next("*/5 * * * *", "2026-12-08T10:16:59.999Z"), "2026-12-08T10:20:00.000Z");
  assert.equal(next("30 2 29 2 *", "2026-12-08T00:00:00Z"), "2028-02-29T02:30:00.000Z");
  assert.equal(next("0 0 1 1 *", "2026-12-31T23:59:00Z"), "2027-01-01T00:00:00.000Z");
  assert.equal(nextCronTime(parseCron("0 0 31 2 *"), at("2026-01-01T00:00:00Z")), null);
});

test("the scheduler fires at selected minutes and never overlaps runs", async () => {
  const clock = createFakeTimers(at("2026-12-08T10:00:30Z"));
  const logs = collectLogs();
  let runs = 0;
  let release;
  const scheduler = createScheduler({
    cron: "* * * * *",
    handler: () => {
      runs++;
      return new Promise((r) => (release = r));
    },
    log: createLogger({ write: logs.write, now: clock.now }),
    now: clock.now,
    timers: clock.timers,
  });
  scheduler.start();
  await clock.advance(29_000);
  assert.equal(runs, 0);
  await clock.advance(1_000); // 10:01:00
  assert.equal(runs, 1);
  await clock.advance(60_000); // 10:02:00, still running: skipped
  assert.equal(runs, 1);
  assert.match(logs.text(), /skipped/);
  release();
  await flush();
  await clock.advance(60_000); // 10:03:00
  assert.equal(runs, 2);
  release();
  await scheduler.stop();
  await clock.advance(600_000);
  assert.equal(runs, 2);
});

test("a rejected run is logged and the next run proceeds", async () => {
  const clock = createFakeTimers(at("2026-12-08T10:00:00Z"));
  const logs = collectLogs();
  let runs = 0;
  const scheduler = createScheduler({ cron: "* * * * *", handler: async () => { runs++; throw new Error("nope"); }, log: createLogger({ write: logs.write, now: clock.now }), now: clock.now, timers: clock.timers });
  scheduler.start();
  await clock.advance(60_000);
  await clock.advance(60_000);
  assert.equal(runs, 2);
  assert.match(logs.text(), /scheduled run failed/);
  await scheduler.stop();
});

test("stop() waits for a running run only up to its grace period, then logs", async () => {
  const clock = createFakeTimers(at("2026-12-08T10:00:00Z"));
  const logs = collectLogs();
  const scheduler = createScheduler({ cron: "* * * * *", handler: () => new Promise(() => {}), log: createLogger({ write: logs.write, now: clock.now }), now: clock.now, timers: clock.timers });
  scheduler.start();
  await clock.advance(60_000);
  assert.equal(scheduler.running, true);
  const started = Date.now();
  await scheduler.stop(50); // the run never finishes
  assert.ok(Date.now() - started < 5_000);
  assert.match(logs.text(), /still running at shutdown/);
});
