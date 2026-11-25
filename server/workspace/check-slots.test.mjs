// The check slots: a third check waits while two run, a killed holder's
// slot is released, the wait note names the holders, and each check gets its
// share of the CPUs.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { CheckSlots, STALE_MS, checkCpus, runKey, waitNote } from "./check-slots.mjs";

const PROGRAM = fileURLToPath(new URL("./check-slots.mjs", import.meta.url));
const ARTIFACTS = (name) => `/runs/2026-11-25/${name}/artifacts`;

async function until(what, check, ms = 10000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

function slotsDir() {
  return join(mkdtempSync(join(tmpdir(), "check-slots-")), ".check-slots");
}

test("a third check waits while two run, says who holds the slots, and starts when one finishes", async () => {
  const dir = slotsDir();
  const work = mkdtempSync(join(tmpdir(), "check-work-"));
  const slots = new CheckSlots(dir);
  slots.setLimit(2);
  // Each check marks that it started, then runs until it is told to finish.
  const check = (name) => `touch ${work}/started-${name}; while [ ! -f ${work}/done-${name} ]; do sleep 0.02; done`;
  const printed = [];
  const run = (name, issue) => slots.run(check(name), { issue, run: `2026-11-25~${name}`, pollMs: 20, print: (line) => printed.push(`${name}: ${line}`) });
  const started = (name) => existsSync(join(work, `started-${name}`));

  const first = run("a", "I-0001");
  await until("the first check", () => started("a"));
  const second = run("b", "I-0002");
  await until("the second check", () => started("b"));
  const third = run("c", "I-0003");
  await until("the third check to wait", () => slots.waitNote("2026-11-25~c") !== "");
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(started("c"), false, "two checks hold both slots");
  assert.equal(slots.waitNote("2026-11-25~c"), "waiting for a check slot: 2 of 2 in use by I-0001, I-0002");
  assert.equal(slots.waitNote("2026-11-25~a"), "", "a holder does not wait");
  assert.deepEqual(printed, ["c: waiting for a check slot: 2 of 2 in use by I-0001, I-0002"], "the note is said once, not on every look");

  writeFileSync(join(work, "done-a"), "");
  assert.equal(await first, 0);
  await until("the third check to start", () => started("c"));
  assert.equal(slots.waitNote("2026-11-25~c"), "");
  assert.match(printed.at(-1), /^c: took a check slot after \d+ s$/);
  writeFileSync(join(work, "done-b"), "");
  writeFileSync(join(work, "done-c"), "");
  assert.deepEqual(await Promise.all([second, third]), [0, 0]);
  assert.deepEqual(readdirSync(dir).filter((name) => name !== "limit"), [], "every slot is released");
});

test("a check's status is the command's, and it gets its share of the CPUs", async () => {
  const dir = slotsDir();
  const work = mkdtempSync(join(tmpdir(), "check-work-"));
  const slots = new CheckSlots(dir);
  slots.setLimit(3);
  assert.equal(await slots.run(`echo "$FACTORY_CHECK_CPUS" > ${work}/cpus; exit 3`, { print: () => {} }), 3);
  assert.equal(readFileSync(join(work, "cpus"), "utf8").trim(), String(checkCpus(3)));
  assert.equal(checkCpus(2, 6), 3, "two checks on 6 CPUs get 3 each, not 6");
  assert.equal(checkCpus(4, 2), 1, "never less than one");
  assert.equal(checkCpus(1, 8), 8);
});

test("a killed holder releases its slot", async () => {
  const dir = slotsDir();
  const slots = new CheckSlots(dir);
  slots.setLimit(1);
  // The program, as the workflows run it, in its own process group.
  const holder = spawn(process.execPath, [PROGRAM, dir, "I-0009", ARTIFACTS("10-00-00-factory.jh"), "sleep 30"], { detached: true, stdio: "ignore" });
  await until("the holder to take the slot", () => slots.read().holders.length === 1);
  assert.deepEqual(slots.read().holders.map((entry) => [entry.issue, entry.run]), [["I-0009", "2026-11-25~10-00-00-factory.jh"]]);
  const me = slots.entry("I-0010", "2026-11-25~10-05-00-factory.jh");
  assert.deepEqual(slots.tryTake(me), { taken: false, note: "waiting for a check slot: 1 of 1 in use by I-0009" });

  process.kill(-holder.pid, "SIGKILL");
  await new Promise((done) => holder.once("exit", done));
  assert.equal(slots.tryTake(me).taken, true, "the dead holder's slot is free at the next look");
  assert.equal(slots.read().waiters.length, 0, "a waiter that takes a slot stops waiting");
  slots.release(me);
});

test("a holder in another container counts while it writes, and is released once it stops", () => {
  const dir = slotsDir();
  const slots = new CheckSlots(dir, { host: "this-one" });
  slots.setLimit(1);
  const now = Date.now();
  const other = new CheckSlots(dir, { host: "other-container" });
  const far = { ...other.entry("I-0001", "k1", now), pid: 4242 };
  other.write("hold", far);
  const me = slots.entry("I-0002", "k2", now);
  assert.equal(slots.tryTake(me, now + STALE_MS - 1000).taken, false, "its pid means nothing here; its last write does");
  assert.equal(slots.tryTake(me, now + STALE_MS + 1000).taken, true, "silent for longer than STALE_MS: gone");
  assert.equal(existsSync(join(dir, `hold-${far.token}.json`)), false);
});

test("waiters take free slots oldest first", () => {
  const dir = slotsDir();
  const slots = new CheckSlots(dir);
  slots.setLimit(1);
  const now = Date.now();
  const holder = slots.entry("I-0001", "k1", now);
  const older = slots.entry("I-0002", "k2", now + 1);
  const newer = slots.entry("I-0003", "k3", now + 2);
  assert.equal(slots.tryTake(holder, now).taken, true);
  assert.equal(slots.tryTake(older, now).taken, false);
  slots.release(holder);
  assert.equal(slots.tryTake(newer, now).taken, false, "an older waiter comes first");
  assert.equal(slots.tryTake(older, now).taken, true);
});

test("the limit is the control plane's, two by default; the run key comes from the artifacts directory", () => {
  const slots = new CheckSlots(slotsDir());
  assert.equal(slots.limit(), 2, "no limit written yet");
  slots.setLimit(5);
  assert.equal(slots.limit(), 5);
  slots.setLimit(0);
  assert.equal(slots.limit(), 2, "a limit that is not a positive integer falls back to two");
  assert.equal(runKey("/runs/2026-11-25/10-00-00-factory.jh/artifacts"), "2026-11-25~10-00-00-factory.jh");
  assert.equal(runKey(""), "");
  assert.equal(waitNote(2, [{ issue: "I-0001" }, { issue: "" }]), "waiting for a check slot: 2 of 2 in use by I-0001, another run");
});
