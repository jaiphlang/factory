// Which process has a ledger open: in-use.json in the ledger's folder, written
// when a store opens it (index.mjs) and removed when that process exits. A
// move refuses a ledger in use (move.mjs), however the factory was started.
// A record whose process is gone, as after a hard kill, is ignored.

import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

export const IN_USE = "in-use.json";
const held = new Set();

export function holdLedger(dir) {
  if (held.has(dir)) return;
  const file = join(dir, IN_USE);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify({ pid: process.pid, host: hostname(), since: new Date().toISOString() })}\n`);
    renameSync(temp, file);
  } catch {
    return;
  }
  if (!held.size) process.once("exit", release);
  held.add(dir);
}

function release() {
  for (const dir of held) {
    if (ledgerUser(dir, { self: true })?.pid === process.pid) rmSync(join(dir, IN_USE), { force: true });
  }
}

// The process using the ledger, other than this one: { pid, host, since,
// elsewhere }, or null. One on another host cannot be checked and counts as in use.
export function ledgerUser(dir, { self = false } = {}) {
  let user;
  try {
    user = JSON.parse(readFileSync(join(dir, IN_USE), "utf8"));
  } catch {
    return null;
  }
  if (!Number.isInteger(user?.pid)) return null;
  if (user.host && user.host !== hostname()) return { ...user, elsewhere: true };
  if (user.pid === process.pid) return self ? user : null;
  try {
    process.kill(user.pid, 0);
    return user;
  } catch (error) {
    return error.code === "EPERM" ? user : null;
  }
}
