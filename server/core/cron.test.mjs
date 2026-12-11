import assert from "node:assert/strict";
import { test } from "node:test";

import { checkTimeZone, cronMatches, nextRun, parseCron } from "./cron.mjs";

const at = (text) => new Date(text);

test("matches lists, ranges and steps", () => {
  const cron = parseCron("*/15 9-17 * * 1-5");
  assert.equal(cronMatches(cron, at("2026-11-16T09:30:00")), true); // Monday
  assert.equal(cronMatches(cron, at("2026-11-16T09:31:00")), false);
  assert.equal(cronMatches(cron, at("2026-11-16T18:00:00")), false);
  assert.equal(cronMatches(cron, at("2026-11-15T09:30:00")), false); // Sunday
});

test("day-of-week 7 is Sunday", () => {
  assert.equal(cronMatches(parseCron("0 0 * * 7"), at("2026-11-15T00:00:00")), true);
});

test("restricted day-of-month and day-of-week match when either does", () => {
  const cron = parseCron("0 0 1 * 1");
  assert.equal(cronMatches(cron, at("2026-12-01T00:00:00")), true); // the 1st, a Tuesday
  assert.equal(cronMatches(cron, at("2026-12-07T00:00:00")), true); // a Monday
  assert.equal(cronMatches(cron, at("2026-12-08T00:00:00")), false);
});

test("nextRun finds the next matching minute", () => {
  assert.equal(nextRun("0 2 * * *", at("2026-11-14T13:05:10")).getTime(), at("2026-11-15T02:00:00").getTime());
  assert.equal(nextRun("30 3 * * 1-5", at("2026-11-14T13:00:00")).getTime(), at("2026-11-16T03:30:00").getTime());
  assert.equal(nextRun("0 0 1 1 *", at("2026-11-14T13:00:00")).getTime(), at("2027-01-01T00:00:00").getTime());
  assert.equal(nextRun("* * * * *", at("2026-11-14T13:00:30")).getTime(), at("2026-11-14T13:01:00").getTime());
});

test("nextRun returns null for a date that never comes", () => {
  assert.equal(nextRun("0 0 31 2 *", at("2026-11-14T13:00:00")), null);
});

test("rejects malformed expressions", () => {
  assert.throws(() => parseCron("* * * *"), /5 fields/);
  assert.throws(() => parseCron("61 * * * *"), /out of range/);
  assert.throws(() => parseCron("a * * * *"), /invalid minute/);
  assert.throws(() => parseCron("*/0 * * * *"), /invalid step/);
});

test("a time zone moves the wall clock the cron reads", () => {
  const cron = parseCron("0 9 * * 1");
  const instant = new Date("2026-12-14T08:00:00Z"); // a Monday, 09:00 in Warsaw (CET)
  assert.equal(cronMatches(cron, instant, "Europe/Warsaw"), true);
  assert.equal(cronMatches(cron, instant, "UTC"), false);
  assert.equal(nextRun("0 2 * * *", new Date("2026-11-14T13:05:10Z"), "UTC").toISOString(), "2026-11-15T02:00:00.000Z");
  assert.equal(nextRun("0 2 * * *", new Date("2026-11-14T13:05:10Z"), "Asia/Kolkata").toISOString(), "2026-11-14T20:30:00.000Z");
  assert.equal(nextRun("0 0 31 2 *", new Date("2026-11-14T13:00:00Z"), "UTC"), null);
});

test("across daylight saving, a missing wall-clock minute is skipped and midnight is not", () => {
  // Europe/Warsaw jumps from 02:00 to 03:00 on 2027-03-28.
  assert.equal(nextRun("30 2 * * *", new Date("2027-03-27T12:00:00Z"), "Europe/Warsaw").toISOString(), "2027-03-29T00:30:00.000Z");
  assert.equal(nextRun("0 0 * * *", new Date("2027-03-27T23:30:00Z"), "Europe/Warsaw").toISOString(), "2027-03-28T22:00:00.000Z");
  // On 2027-10-31 it falls back from 03:00 to 02:00: 02:30 happens twice.
  const first = nextRun("30 2 * * *", new Date("2027-10-30T12:00:00Z"), "Europe/Warsaw");
  assert.equal(first.toISOString(), "2027-10-31T00:30:00.000Z");
  assert.equal(nextRun("30 2 * * *", first, "Europe/Warsaw").toISOString(), "2027-10-31T01:30:00.000Z");
});

test("an unknown time zone is refused", () => {
  assert.doesNotThrow(() => checkTimeZone("UTC"));
  assert.throws(() => checkTimeZone("Mars/Olympus"), /unknown time zone "Mars\/Olympus"/);
  assert.throws(() => checkTimeZone(""), /time zone must be a name/);
});
