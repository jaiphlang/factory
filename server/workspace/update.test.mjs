// A release update that does not become healthy returns to the previous tag
// and the backup taken before the checkout. A healthy one stays. A branch,
// or any checkout that is not detached at exactly one release tag, is not
// moved. A rollback that cannot check out the previous tag stops in one
// sentence and does not change the backup.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseCsv } from "../core/csv.mjs";
import { openUpdate as exportedOpenUpdate, releaseTag as exportedReleaseTag, rollbackBackupName as exportedRollbackBackupName, settleUpdate as exportedSettleUpdate } from "./index.mjs";
import { UPDATE_DEADLINE_SECONDS, openUpdate, releaseTag, rollbackBackupName, settleUpdate } from "./update.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
const head = (cwd) => git(cwd, "rev-parse", "HEAD");
const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-update-"));
  dirs.push(dir);
  return dir;
};

function clock() {
  let ms = 0;
  return {
    nowMs: () => ms,
    sleep: async (n) => { ms += n; },
    date: () => new Date(Date.UTC(2026, 10, 26)),
    get ms() { return ms; },
  };
}

function proc() {
  return {
    exitCode: null,
    signalCode: null,
    kill() {
      this.exitCode = 0;
      this.signalCode = "SIGTERM";
    },
  };
}

function commit(cwd, name, body) {
  writeFileSync(join(cwd, name), body);
  git(cwd, "add", "-A");
  git(cwd, "commit", "--quiet", "-m", body.trim());
}

function releaseRepo() {
  const home = fresh();
  git(home, "init", "--quiet", "--initial-branch", "main");
  commit(home, "README.md", "one\n");
  git(home, "tag", "v0.1.0");
  commit(home, "README.md", "two\n");
  git(home, "tag", "v0.2.0");
  git(home, "checkout", "--quiet", "--detach", "v0.1.0");
  return home;
}

function layout(state) {
  mkdirSync(join(state, "ledger"), { recursive: true });
  writeFileSync(join(state, "ledger", "marker.txt"), "old\n");
  writeFileSync(join(state, "ledger", "state.json"), "{\"paused\":false}\n");
  writeFileSync(join(state, "ledger", "dispatch.csv"), "at,kind,def,run_id,issue,stage,schedule,connector,by,note\n2026-01-01T00:00:00.000Z,control,,,,,,,factory,before\n");
  writeFileSync(join(state, "version.json"), `${JSON.stringify({ schema_version: 2, factory_version: "0.1.0" }, null, 2)}\n`);
  const factory = join(state, "clone", ".jaiph", "factory", "factory.json");
  mkdirSync(dirname(factory), { recursive: true });
  writeFileSync(factory, "{\"check\":\"old\"}\n");
}

function migrated(state) {
  writeFileSync(join(state, "ledger", "marker.txt"), "new\n");
  writeFileSync(join(state, "ledger", "state.json"), "{\"paused\":true}\n");
  writeFileSync(join(state, "ledger", "dispatch.csv"), "at,kind,def,run_id,issue,stage,schedule,connector,by,note\n2026-01-01T00:00:00.000Z,control,,,,,,,factory,after\n");
  writeFileSync(join(state, "version.json"), `${JSON.stringify({ schema_version: 9, factory_version: "9.0.0" }, null, 2)}\n`);
  writeFileSync(join(state, "clone", ".jaiph", "factory", "factory.json"), "{\"check\":\"new\"}\n");
}

function request(state, tag) {
  writeFileSync(join(state, "pending-update.json"), `${JSON.stringify({ tag })}\n`);
}

function tree(dir) {
  const out = [];
  const walk = (current) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      if (lstatSync(path).isDirectory()) walk(path);
      else out.push([relative(dir, path), readFileSync(path).toString("hex")]);
    }
  };
  if (dir) walk(dir);
  return out;
}

function prepare(env = {}, arrange = () => {}) {
  const home = releaseRepo();
  const state = fresh();
  layout(state);
  arrange(state);
  const previous = head(home);
  request(state, "v0.2.0");
  const time = clock();
  const update = openUpdate({ home, stateDir: state, env, now: time.date });
  assert.equal(update.watch, true);
  assert.equal(update.previous, "v0.1.0");
  assert.equal(head(home), git(home, "rev-parse", "v0.2.0"));
  assert.equal(readFileSync(join(home, "README.md"), "utf8"), "two\n");
  assert.equal(existsSyncSafe(join(state, "pending-update.json")), false);
  return { home, state, previous, time, update };
}

function existsSyncSafe(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

async function settle(ctx, { healthy, env = {} }) {
  return settleUpdate({
    ...ctx.update,
    child: proc(),
    env,
    stopping: () => false,
    now: ctx.time.date,
    nowMs: ctx.time.nowMs,
    sleep: ctx.time.sleep,
    healthy,
  });
}

test("a failed update returns to the previous tag and restores the backup", async () => {
  const ctx = prepare();
  migrated(ctx.state);
  const backup = tree(ctx.update.backup);
  assert.equal(UPDATE_DEADLINE_SECONDS, 120);
  const outcome = await settle(ctx, { healthy: async () => false });
  assert.equal(outcome, "rolled");
  assert.ok(ctx.time.ms >= UPDATE_DEADLINE_SECONDS * 1000, "the new version is kept until the deadline");
  assert.equal(head(ctx.home), ctx.previous);
  assert.equal(readFileSync(join(ctx.home, "README.md"), "utf8"), "one\n");
  assert.equal(readFileSync(join(ctx.state, "ledger", "marker.txt"), "utf8"), "old\n");
  assert.equal(readFileSync(join(ctx.state, "ledger", "state.json"), "utf8"), "{\"paused\":false}\n");
  assert.equal(readFileSync(join(ctx.state, "version.json"), "utf8"), `${JSON.stringify({ schema_version: 2, factory_version: "0.1.0" }, null, 2)}\n`);
  assert.equal(readFileSync(join(ctx.state, "clone", ".jaiph", "factory", "factory.json"), "utf8"), "{\"check\":\"old\"}\n");
  const notes = parseCsv(readFileSync(join(ctx.state, "ledger", "dispatch.csv"), "utf8"));
  assert.ok(notes.some((row) => row.note === "before"));
  assert.ok(notes.some((row) => row.kind === "control" && row.note === "rolled back to v0.1.0 and restored the backup"));
  assert.equal(existsSyncSafe(join(ctx.state, "update.json")), false);
  assert.deepEqual(tree(ctx.update.backup), backup, "the backup itself is not rewritten");
  assert.equal(readFileSync(join(ctx.update.backup, "ledger", "dispatch.csv"), "utf8").includes("rolled back"), false);
});

test("a rollback restores a SQLite ledger's database with its folder, and notes nothing in a CSV it does not read", async () => {
  const ctx = prepare({}, (state) => {
    rmSync(join(state, "ledger", "dispatch.csv"));
    writeFileSync(join(state, "ledger", "ledger.db"), "old database\n");
    writeFileSync(join(state, "ledger", "kept-in.json"), `${JSON.stringify({ backend: "sqlite" })}\n`);
  });
  writeFileSync(join(ctx.state, "ledger", "ledger.db"), "migrated database\n");
  assert.equal(await settle(ctx, { healthy: async () => false }), "rolled");
  assert.equal(readFileSync(join(ctx.state, "ledger", "ledger.db"), "utf8"), "old database\n");
  assert.equal(existsSyncSafe(join(ctx.state, "ledger", "dispatch.csv")), false);
});

test("a healthy update keeps the new version", async () => {
  const ctx = prepare();
  migrated(ctx.state);
  let probes = 0;
  const outcome = await settle(ctx, { healthy: async () => ++probes >= 2 });
  assert.equal(outcome, "kept");
  assert.equal(probes, 2);
  assert.ok(ctx.time.ms < UPDATE_DEADLINE_SECONDS * 1000);
  assert.equal(head(ctx.home), git(ctx.home, "rev-parse", "v0.2.0"));
  assert.equal(readFileSync(join(ctx.home, "README.md"), "utf8"), "two\n");
  assert.equal(readFileSync(join(ctx.state, "ledger", "marker.txt"), "utf8"), "new\n");
  assert.equal(readFileSync(join(ctx.state, "version.json"), "utf8").includes("\"schema_version\": 9"), true);
  assert.equal(readFileSync(join(ctx.update.backup, "ledger", "marker.txt"), "utf8"), "old\n");
  assert.equal(existsSyncSafe(join(ctx.state, "update.json")), false);
  assert.equal(readFileSync(join(ctx.state, "ledger", "dispatch.csv"), "utf8").includes("rolled back"), false);
});

function verified(commit, extra = {}) {
  const home = releaseRepo();
  const state = fresh();
  layout(state);
  const target = commit ?? git(home, "rev-parse", "v0.2.0");
  writeFileSync(join(state, "pending-update.json"), `${JSON.stringify({ tag: "v0.2.0", commit: target, ...extra })}\n`);
  return { home, state, target };
}

test("a request with a verified commit moves to that commit", () => {
  const { home, state, target } = verified();
  const update = openUpdate({ home, stateDir: state, env: {}, now: clock().date });
  assert.equal(update.watch, true);
  assert.equal(head(home), target);
  assert.equal(existsSyncSafe(join(state, "pending-update.json")), false);
});

test("a tag that moved after it was verified is not checked out", () => {
  const { home, state } = verified(git(releaseRepo(), "rev-parse", "HEAD"));
  const update = openUpdate({ home, stateDir: state, env: {}, now: clock().date });
  assert.equal(update.watch, false);
  assert.match(update.refused, /v0\.2\.0 no longer points at the commit that was verified, so this checkout was not moved\./);
  assert.equal(releaseTag(home), "v0.1.0");
  assert.equal(existsSyncSafe(join(state, "update.json")), false);
  assert.equal(existsSyncSafe(join(state, "pending-update.json")), false);
});

test("a checkout that does not end on the verified commit goes back to the previous tag", () => {
  const { home, state, target } = verified();
  const wrong = (cwd, args) => git(cwd, ...(args[0] === "checkout" && args[2] === target ? ["checkout", "--quiet", "--detach", "v0.1.0"] : args));
  const update = openUpdate({ home, stateDir: state, env: {}, now: clock().date, git: wrong });
  assert.equal(update.watch, false);
  assert.match(update.refused, /not on the commit that was verified for v0\.2\.0, so it went back to v0\.1\.0\./);
  assert.equal(releaseTag(home), "v0.1.0");
  assert.equal(existsSyncSafe(join(state, "update.json")), false);
});

test("a request whose commit is not a full commit id is refused without moving", () => {
  const { home, state } = verified("v0.2.0");
  const update = openUpdate({ home, stateDir: state, env: {}, now: clock().date });
  assert.match(update.refused, /not a release tag/);
  assert.equal(releaseTag(home), "v0.1.0");
});

test("a development checkout is not moved", () => {
  const home = fresh();
  git(home, "init", "--quiet", "--initial-branch", "main");
  commit(home, "README.md", "branch\n");
  git(home, "tag", "v0.2.0");
  git(home, "checkout", "--quiet", "-b", "side");
  commit(home, "README.md", "side\n");
  git(home, "tag", "v0.3.0");
  git(home, "checkout", "--quiet", "main");
  const state = fresh();
  layout(state);
  const stayed = head(home);
  request(state, "v0.3.0");
  const update = openUpdate({ home, stateDir: state, env: {}, now: () => new Date(Date.UTC(2026, 10, 26)) });
  assert.equal(releaseTag(home), null);
  assert.equal(update.watch, false);
  assert.equal(update.refused, "This is a development checkout, so it was not moved to v0.3.0.");
  assert.equal(head(home), stayed);
  assert.equal(readFileSync(join(home, "README.md"), "utf8"), "branch\n");
  assert.equal(existsSyncSafe(join(state, "backups")), false);
  assert.equal(existsSyncSafe(join(state, "pending-update.json")), false);

  git(home, "checkout", "--quiet", "--detach", "v0.3.0");
  git(home, "tag", "-d", "v0.3.0");
  const detached = head(home);
  request(state, "v0.2.0");
  const untagged = openUpdate({ home, stateDir: state, env: {} });
  assert.equal(untagged.refused, "This is a development checkout, so it was not moved to v0.2.0.");
  assert.equal(head(home), detached);

  git(home, "tag", "v0.1.0");
  git(home, "tag", "v0.1.1");
  request(state, "v0.2.0");
  const ambiguous = openUpdate({ home, stateDir: state, env: {} });
  assert.equal(releaseTag(home), null, "two release tags is not a guess");
  assert.equal(ambiguous.refused, "This is a development checkout, so it was not moved to v0.2.0.");
  assert.equal(head(home), detached);
});

test("a failed rollback reports and keeps the backup", async () => {
  const ctx = prepare({ FACTORY_UPDATE_DEADLINE: "1" });
  migrated(ctx.state);
  const backup = tree(ctx.update.backup);
  git(ctx.home, "tag", "-d", "v0.1.0");
  const error = await settle(ctx, { healthy: async () => false, env: { FACTORY_UPDATE_DEADLINE: "1" } }).then(() => null, (caught) => caught);
  assert.ok(error);
  assert.equal(error.message.includes("\n"), false);
  assert.match(error.message, /^Rolling back to v0\.1\.0 failed \(.+\), so the factory stopped and the backup at \S+ was left untouched\.$/);
  assert.equal(error.message.includes(ctx.update.backup), true);
  assert.deepEqual(tree(ctx.update.backup), backup);
  assert.equal(readFileSync(join(ctx.state, "ledger", "marker.txt"), "utf8"), "new\n", "migrated data stays when the rollback cannot check out");
  assert.equal(head(ctx.home), git(ctx.home, "rev-parse", "v0.2.0"));
  assert.equal(existsSyncSafe(join(ctx.state, "update.json")), true);
});

test("a deadline that is not a whole number of seconds does not move a release install", () => {
  const home = releaseRepo();
  const state = fresh();
  const stayed = head(home);
  request(state, "v0.2.0");
  const error = (() => {
    try {
      openUpdate({ home, stateDir: state, env: { FACTORY_UPDATE_DEADLINE: "0" } });
      return null;
    } catch (caught) {
      return caught;
    }
  })();
  assert.equal(error.message, "FACTORY_UPDATE_DEADLINE must be a whole number of seconds from 1 to 99999.");
  assert.equal(head(home), stayed);
  assert.equal(existsSyncSafe(join(state, "backups")), false);
});

test("the deadline and the rollback sentence are the documented ones", () => {
  const updating = readFileSync(join(root, "docs", "updating.md"), "utf8");
  const configuration = readFileSync(join(root, "docs", "configuration.md"), "utf8");
  assert.equal(UPDATE_DEADLINE_SECONDS, 120);
  assert.match(updating, /The default is 120\./);
  assert.match(updating, /factory rolled back to v0\.1\.0 and restored the backup/);
  assert.match(configuration, /\| `FACTORY_UPDATE_DEADLINE` \|/);
  const launcher = readFileSync(join(root, "bin", "factory"), "utf8");
  assert.match(launcher, /const handOver = fresh && !update\.watch/);
  assert.match(launcher, /The backup is restored\. The previous version starts only now\./);
  assert.equal(exportedOpenUpdate, openUpdate);
  assert.equal(exportedSettleUpdate, settleUpdate);
  assert.equal(exportedReleaseTag, releaseTag);
  assert.equal(exportedRollbackBackupName, rollbackBackupName);
});

test("Updating the factory is linked from configuration, the changelog, and the docs index", () => {
  const updating = readFileSync(join(root, "docs", "updating.md"), "utf8");
  assert.match(updating, /schema_version/);
  assert.match(updating, /Only the last five snapshots are kept/);
  assert.match(updating, /Three kinds of change/);
  assert.match(updating, /two-step contract rule/);
  assert.match(updating, /"version": "0\.2\.1"/);
  assert.match(readFileSync(join(root, "docs", "configuration.md"), "utf8"), /\]\(updating\.md\)/);
  assert.match(readFileSync(join(root, "CHANGELOG.md"), "utf8"), /\]\(docs\/updating\.md\)/);
  assert.match(readFileSync(join(root, "README.md"), "utf8"), /\]\(docs\/updating\.md\)/);
});
