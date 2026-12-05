// An Integrate that fast-forwarded the clone but whose "done" write was lost
// (a dropped database connection, a kill) leaves its issue merging with no
// run. Sent back to Integrate, it would replay a patch already in the clone
// and end in Needs attention although it landed. finishLanded finds the
// approved change in the clone's commits and finishes the landing instead.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { inspectPatch } from "../server/core/patch.mjs";
import { finishLanded } from "../server/factory/integrate-settle.mjs";
import { requeueInterrupted } from "../server/factory/settle.mjs";
import { Store } from "../server/ledger/index.mjs";

const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"];
const gitText = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
const git = (cwd, ...args) => gitText(cwd, ...args).trim();
const FORM = ["format-patch", "--no-signature", "--stdout", "--src-prefix=a/", "--dst-prefix=b/"];

function world() {
  const root = mkdtempSync(join(tmpdir(), "landed-recovery-"));
  const clone = join(root, "clone");
  mkdirSync(clone);
  git(clone, "init", "-q", "-b", "main");
  writeFileSync(join(clone, "a.md"), "one\n");
  git(clone, ...IDENTITY, "add", "-A");
  git(clone, ...IDENTITY, "commit", "-qm", "start");
  const commit = (file, text, message) => {
    mkdirSync(join(clone, file, ".."), { recursive: true });
    writeFileSync(join(clone, file), text);
    git(clone, ...IDENTITY, "add", "-A");
    git(clone, ...IDENTITY, "commit", "-qm", message);
    return git(clone, "rev-parse", "HEAD");
  };
  const store = new Store(join(root, "ledger"), { guard: "throw" });
  const logged = [];
  const factory = {
    store,
    config: { cloneDir: clone, handoffDir: join(root, "handoff") },
    repo: { git, gitText },
    baseBranch: "main",
    changesWorkflows: (issue) => (issue.patch?.paths ?? []).some((path) => path.startsWith(".jaiph/")),
    log: (line) => logged.push(line),
  };
  factory.finishLanded = (issue) => finishLanded(factory, issue);
  factory.failIssue = async () => assert.fail("not a failure");
  return { clone, commit, store, factory, logged };
}

async function merging(store, clone, commitSha, extra = {}) {
  const parsed = inspectPatch(gitText(clone, ...FORM, "-1", commitSha));
  const issue = await store.createIssue({ title: "Append a line" });
  return store.update(issue, (draft, op) => {
    draft.patch = { id: parsed.id, change_id: parsed.change, paths: ["a.md"], ...extra };
    draft.approved_patch_id = parsed.id;
    draft.approved_change_id = parsed.change;
    op.transition("approved", "human");
    op.transition("merging", "factory");
  });
}

test("an issue whose commit is already in the clone is finished, not integrated again", async () => {
  const { clone, commit, store, factory } = world();
  const landed = commit("a.md", "one\ntwo\n", "I-0001 append");
  commit("b.md", "other\n", "someone else's change");
  const issue = await merging(store, clone, landed);
  await requeueInterrupted(factory, issue, "check", "The factory restarted while this stage was starting.");
  const done = store.getIssue(issue.id);
  assert.equal(done.state, "done");
  assert.equal(done.commit, landed);
  assert.match(done.history.at(-1).note, /its Integrate's result was not recorded, and the commit was found in the clone/);
});

test("an issue whose change is not in the clone goes back to Integrate as before", async () => {
  const { clone, commit, store, factory } = world();
  const elsewhere = commit("a.md", "one\ntwo\n", "I-0001 append");
  git(clone, "reset", "-q", "--hard", "HEAD~1");
  const issue = await merging(store, clone, elsewhere);
  await requeueInterrupted(factory, issue, "check", "gone");
  assert.equal(store.getIssue(issue.id).state, "approved");
});

test("a commit another issue landed as is not taken, and a workflow change is left to its validation", async () => {
  const { clone, commit, store, factory } = world();
  const landed = commit("a.md", "one\ntwo\n", "I-0001 append");
  const first = await merging(store, clone, landed);
  await store.update(first, (draft, op) => {
    draft.commit = landed;
    op.transition("done", "factory");
  });
  const second = await merging(store, clone, landed);
  assert.equal(await finishLanded(factory, store.getIssue(second.id)), false, "the same change landed by another issue");
  git(clone, "reset", "-q", "--hard", "HEAD~1");
  const flows = commit(".jaiph/x.jh", "x\n", "workflow change");
  const third = await merging(store, clone, flows, { paths: [".jaiph/x.jh"] });
  assert.equal(await finishLanded(factory, store.getIssue(third.id)), false);
});
