// Submitted patches: how a file becomes one mail on its base, the gates
// before triage, and what triage and the build are handed.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { ActionError } from "../core/errors.mjs";
import { inspectPatch } from "../core/patch.mjs";
import { Repo } from "../workspace/index.mjs";
import { builderFeedback } from "./requests.mjs";
import { stageCall } from "./stages.mjs";
import { SUBMITTED_NOTE, TRIAGE_PATCH_CHARS, patchTriageInput, refusesSubmitted, authoredPatch, splitMails, submitPatch } from "./submit.mjs";
import { updateInPlace } from "../core/recipe.mjs";

const dir = mkdtempSync(join(tmpdir(), "factory-submit-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const git = (...args) => execFileSync("git", ["-c", "user.name=Ann Author", "-c", "user.email=ann@example.invalid", ...args], { cwd: dir, encoding: "utf8" }).trim();
git("init", "--quiet", "--initial-branch", "main");
writeFileSync(join(dir, "README.md"), "# demo\n");
git("add", "-A");
git("commit", "--quiet", "-m", "init");
const root = git("rev-parse", "HEAD");

// Two commits on a side branch, written as one format-patch file with its
// base, then dropped: the clone's head never has them.
git("checkout", "--quiet", "-b", "side");
writeFileSync(join(dir, "greet.txt"), "hello\n");
git("add", "-A");
git("commit", "--quiet", "-m", "Add a greeting", "-m", "People asked for one.");
writeFileSync(join(dir, "greet.txt"), "hello\nworld\n");
git("commit", "--quiet", "-am", "Greet the world too");
const series = git("format-patch", "--stdout", `--base=${root}`, root);
const second = git("format-patch", "--stdout", "-1", "HEAD");
git("checkout", "--quiet", "main");
// The clone moves on: a submitted base-commit is still in its history.
writeFileSync(join(dir, "NOTES.md"), "notes\n");
git("add", "-A");
git("commit", "--quiet", "-m", "notes");

function fakeFactory() {
  const patches = new Map();
  const factory = {
    repo: new Repo({ cloneDir: dir }),
    store: {
      issues: [],
      createIssue(fields) {
        const issue = { id: `I-000${this.issues.length + 1}`, state: "queued", history: [], thread: [], patch: null, ...fields };
        this.issues.push(issue);
        return issue;
      },
      saveIssue() {},
      update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
      draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
      savePatch: (id, text) => patches.set(id, text),
      readPatch: (id) => patches.get(id) ?? null,
      say: (issue, by, kind, text) => issue.thread.push({ by, kind, text }),
    },
    needsAttention(issue, from, message) {
      Object.assign(issue, { state: "attention", failed_from: from, error: message });
    },
    handoff: (issue) => `/handoff/${issue.id}.patch`,
    forAgent: (text) => text,
    referencedIssues: () => "",
    triageContext: () => "Priority: medium",
    check: "npm test",
  };
  for (const fn of [submitPatch, refusesSubmitted, patchTriageInput, builderFeedback]) factory[fn.name] = (...args) => fn(factory, ...args);
  return factory;
}

test("a format-patch series becomes one issue: one mail on its base, with the first subject and the author", async () => {
  const factory = fakeFactory();
  const issue = await factory.submitPatch({ text: series, name: "greet.patch" });
  assert.equal(issue.type, "patch");
  assert.equal(issue.state, "queued");
  assert.equal(issue.title, "Add a greeting");
  assert.match(issue.body, /People asked for one\.[\s\S]*Greet the world too/);
  const stored = await factory.store.readPatch(issue.id);
  const facts = inspectPatch(stored);
  assert.equal(facts.malformed, "");
  assert.deepEqual(facts.paths, ["greet.txt"]);
  assert.match(stored, /^From: Ann Author <ann@example\.invalid>$/m);
  assert.equal(stored.match(/^From [0-9a-f]{40} /gm).length, 1, "one mail");
  assert.equal(issue.patch.base_sha, root, "the base-commit trailer names a commit in the clone's history");
  assert.deepEqual(issue.patch.stat, [["greet.txt", 2, 0]]);
  assert.equal(issue.patch.file, "greet.patch");
  assert.deepEqual(issue.submitted, { file: "greet.patch", base_sha: root, author: "Ann Author", email: "ann@example.invalid", credited: true }, "kept apart from the patch the check replaces");
  // Out of order in the file: [PATCH n/m] puts them back.
  const { mails } = splitMails(series);
  const shuffled = await factory.submitPatch({ text: `${mails[1]}\n${mails[0]}` });
  assert.equal(shuffled.title, "Add a greeting");
  assert.equal(shuffled.patch.id, issue.patch.id);
  assert.equal(shuffled.patch.base_sha, git("rev-parse", "HEAD"), "without the trailer the base is the clone's head");
});

test("mails that do not apply in sequence are refused", async () => {
  const factory = fakeFactory();
  await assert.rejects(async () => factory.submitPatch({ text: second }), (error) => error instanceof ActionError && /does not apply/.test(error.message));
  const [one, two] = splitMails(series).mails;
  // Unnumbered, the file order is the order: the second mail first does not apply.
  const unnumbered = (mail) => mail.replace(/\[PATCH \d\/\d\] /, "");
  await assert.rejects(async () => factory.submitPatch({ text: `${unnumbered(two)}\n${unnumbered(one)}` }), /mail 1 of 2 does not apply/);
  assert.equal(factory.store.issues.length, 0);
});

test("a plain git diff is titled by its file name and based on the clone's head", async () => {
  const factory = fakeFactory();
  const diff = "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n # demo\n+More.\n";
  const issue = await factory.submitPatch({ text: diff, name: "more-readme.diff", note: "Please take this." });
  assert.equal(issue.title, "more-readme");
  assert.equal(issue.patch.base_sha, git("rev-parse", "HEAD"));
  assert.equal(inspectPatch(await factory.store.readPatch(issue.id)).malformed, "");
  assert.deepEqual(issue.thread.map(({ at, ...entry }) => entry), [{ by: "human", kind: "comment", text: "Please take this." }]);
});

test("a patch that touches .jaiph goes to you before triage, with the reason", async () => {
  const factory = fakeFactory();
  const diff = "diff --git a/.jaiph/x.jh b/.jaiph/x.jh\nnew file mode 100644\n--- /dev/null\n+++ b/.jaiph/x.jh\n@@ -0,0 +1 @@\n+x\n";
  const issue = await factory.submitPatch({ text: diff });
  assert.equal(issue.state, "attention");
  assert.equal(issue.failed_from, "queued");
  assert.match(issue.error, /may not change anything under \.jaiph\/[\s\S]*- \.jaiph\/x\.jh/);
  // A retry is gated again.
  issue.state = "queued";
  assert.equal(await factory.refusesSubmitted(issue), true);
  assert.equal(issue.state, "attention");
});

test("a mail smuggled in after the signature is refused", async () => {
  const factory = fakeFactory();
  const [one] = splitMails(series).mails;
  const smuggled = one.replace(/^-- \n.*$/m, "-- \n--- a/.jaiph/x\n+++ b/.jaiph/x\n@@ -1 +1 @@\n-a\n+b");
  await assert.rejects(async () => factory.submitPatch({ text: smuggled }), /not one git writes/);
});

test("triage reads the patch clipped, with the diffstat and the whole patch's path", async () => {
  const factory = fakeFactory();
  const lines = Array.from({ length: 6000 }, (_, index) => `+line ${index}`).join("\n");
  const diff = `diff --git a/big.txt b/big.txt\nnew file mode 100644\n--- /dev/null\n+++ b/big.txt\n@@ -0,0 +1,6000 @@\n${lines}\n`;
  const issue = await factory.submitPatch({ text: diff, name: "big.patch" });
  const [def, args] = await stageCall(factory, "triage", issue);
  assert.equal(def, "triage");
  assert.ok(args.body.length < TRIAGE_PATCH_CHARS + 100);
  assert.match(args.body, /truncated/);
  assert.match(args.context, new RegExp(`<submitted_patch file="/handoff/${issue.id}\\.patch" base="[0-9a-f]{40}" clipped="yes">`));
  assert.match(args.context, /1 file\(s\) changed, \+6000 -0\nbig\.txt \| \+6000 -0\n<\/submitted_patch>/);
  assert.match(args.context, /Priority: medium/);
});

test("a patch issue builds with the submitted patch as its previous attempt", async () => {
  const factory = fakeFactory();
  const issue = { id: "I-0009", type: "patch", title: "t", plan: "### Goal\nAdd it.", feedback: "", fresh: true };
  const [def, args] = await stageCall(factory, "build", issue);
  assert.equal(def, "build");
  assert.equal(args.prior_patch, "/handoff/I-0009.patch");
  assert.ok(args.plan.endsWith(SUBMITTED_NOTE));
  const change = (await stageCall(factory, "build", { ...issue, type: "change" }))[1];
  assert.deepEqual([change.prior_patch, change.plan], ["", "### Goal\nAdd it."]);
});

// The author and message git am would commit from a mail.
const committed = (factory, mail) => {
  const info = factory.repo.mailInfo(mail);
  return { author: `${info.author} <${info.email}>`, message: `${info.subject}\n\n${info.message}` };
};

test("a trusted source's author is the commit's author; anyone else's is a trailer", async () => {
  const factory = fakeFactory();
  const trusted = await factory.submitPatch({ text: series, name: "greet.patch" });
  assert.deepEqual(committed(factory, await factory.store.readPatch(trusted.id)).author, "Ann Author <ann@example.invalid>");
  assert.doesNotMatch(await factory.store.readPatch(trusted.id), /Submitted-by/);
  // A connector's author who is not trusted is only claimed: the factory is
  // the author.
  const untrusted = await factory.submitPatch({ text: series, external: { type: "github", id: "7", trusted: false } });
  const commit = committed(factory, await factory.store.readPatch(untrusted.id));
  assert.equal(commit.author, "Jaiph Factory <no-reply@jaiph.org>");
  assert.match(commit.message, /People asked for one\.[\s\S]*\n\nSubmitted-by: Ann Author <ann@example\.invalid>$/);
  assert.equal(untrusted.submitted.credited, false);
  // A plain diff names nobody.
  const diff = await factory.submitPatch({ text: "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n # demo\n+More.\n", name: "more.diff" });
  assert.deepEqual(committed(factory, await factory.store.readPatch(diff.id)), { author: "Jaiph Factory <no-reply@jaiph.org>", message: "more\n\n" });
});

test("the check's mail keeps the submission's authorship; a build's credits the submitter in a trailer", async () => {
  const factory = fakeFactory();
  const head = git("rev-parse", "HEAD");
  // What a run writes: the factory as author, the flows' message.
  const runMail = async (issue) => factory.repo.squashDiffs(head, [await factory.store.readPatch(issue.id)], { message: `Add a greeting\n\nBuilt by jaiph-factory task ${issue.id}.` }).text;
  const trusted = await factory.submitPatch({ text: series });
  const untrusted = await factory.submitPatch({ text: series, external: { type: "github", id: "7", trusted: false } });

  const merged = await authoredPatch(factory, trusted, await runMail(trusted), "merged", head);
  assert.deepEqual(committed(factory, merged), committed(factory, await factory.store.readPatch(trusted.id)));
  assert.equal(inspectPatch(merged).id, trusted.patch.id, "the change is the same");
  const kept = committed(factory, await authoredPatch(factory, untrusted, await runMail(untrusted), "merged", head));
  assert.equal(kept.author, "Jaiph Factory <no-reply@jaiph.org>");
  assert.match(kept.message, /Submitted-by: Ann Author <ann@example\.invalid>$/);

  // After Send to build an agent changed the code: the factory is the author.
  for (const [issue, trailer] of [[trusted, "Co-authored-by"], [untrusted, "Submitted-by"]]) {
    const built = committed(factory, await authoredPatch(factory, issue, await runMail(issue), "built", head));
    assert.equal(built.author, "Jaiph Factory <no-reply@jaiph.org>");
    assert.match(built.message, new RegExp(`Built by jaiph-factory task ${issue.id}\\.\n\n${trailer}: Ann Author <ann@example\\.invalid>$`));
  }
  const change = { id: "I-0099", type: "change" };
  assert.equal(await authoredPatch(factory, change, "anything", "built", head), "anything", "other issues are left alone");
});
