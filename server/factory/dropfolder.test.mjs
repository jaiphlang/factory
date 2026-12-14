// Drop folder: a regular file becomes an issue or a submitted patch.
// A symlink is left in place, wherever it points, and logged once.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { updateInPlace } from "../core/recipe.mjs";
import { Repo } from "../workspace/index.mjs";
import { ingestDropFolder } from "./dropfolder.mjs";
import { inboxStat, InboxRefusal } from "./inbox-file.mjs";
import { ingestPatchFile, refusesSubmitted, submitPatch } from "./submit.mjs";

const SECRET = "DROP_SECRET_7f3a9c";
const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function layout() {
  const root = mkdtempSync(join(tmpdir(), "factory-drop-"));
  roots.push(root);
  const inbox = join(root, "inbox");
  mkdirSync(join(inbox, "processed"), { recursive: true });
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), SECRET);
  return { root, inbox, outside };
}

function factoryFor(root, repo) {
  const logged = [];
  const patches = new Map();
  const factory = {
    log: (line) => logged.push(line),
    logged,
    patches,
    repo,
    store: {
      dir: root,
      issues: [],
      createIssue(fields) {
        const issue = { id: `I-${this.issues.length + 1}`, state: "queued", history: [], thread: [], patch: null, body: "", ...fields };
        this.issues.push(issue);
        return issue;
      },
      saveIssue() {},
      update(ref, recipe, options) {
        return updateInPlace((id) => this.issues.find((issue) => issue.id === id), ref, recipe, options);
      },
      draft(ref) {
        return typeof ref === "string" ? this.issues.find((issue) => issue.id === ref) : ref;
      },
      savePatch: (id, text) => patches.set(id, text),
      readPatch: (id) => patches.get(id) ?? null,
      say() {},
    },
    needsAttention(issue, from, message) {
      Object.assign(issue, { state: "attention", failed_from: from, error: message });
    },
  };
  factory.ingestPatchFile = (path, name) => ingestPatchFile(factory, path, name);
  factory.submitPatch = (fields) => submitPatch(factory, fields);
  factory.refusesSubmitted = (issue) => refusesSubmitted(factory, issue);
  return factory;
}

function dumped(factory) {
  return JSON.stringify({ issues: factory.store.issues, patches: [...factory.patches.values()], log: factory.logged });
}

function stillLinked(inbox, name) {
  assert.equal(lstatSync(join(inbox, name)).isSymbolicLink(), true, name);
  assert.equal(readdirSync(join(inbox, "processed")).some((entry) => entry.endsWith(`-${name}`)), false, `${name} was moved`);
}

test("a regular file becomes an issue and a submitted patch, and both move to processed", { timeout: 10000 }, async () => {
  const { root, inbox } = layout();
  const clone = join(root, "clone");
  mkdirSync(clone);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Ann Author", "-c", "user.email=ann@example.invalid", ...args], { cwd: clone, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch", "main");
  writeFileSync(join(clone, "README.md"), "# demo\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "init");
  writeFileSync(join(inbox, "idea.md"), "# Dropped title\n\nThe body.\n");
  writeFileSync(join(inbox, "change.patch"), "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n # demo\n+More.\n");
  const factory = factoryFor(root, new Repo({ cloneDir: clone }));
  await ingestDropFolder(factory);
  const idea = factory.store.issues.find((issue) => issue.title === "Dropped title");
  const patch = factory.store.issues.find((issue) => issue.type === "patch");
  assert.equal(idea.body, "The body.");
  assert.equal(idea.source, "file");
  assert.equal(patch.title, "change");
  assert.equal(patch.source, "file");
  assert.throws(() => lstatSync(join(inbox, "idea.md")));
  assert.throws(() => lstatSync(join(inbox, "change.patch")));
  const moved = readdirSync(join(inbox, "processed"));
  assert.equal(moved.some((name) => name.endsWith("-idea.md")), true);
  assert.equal(moved.some((name) => name.endsWith("-change.patch")), true);
});

test("a symlink to a file outside the inbox is not ingested and is logged once", { timeout: 5000 }, async () => {
  const { root, inbox } = layout();
  const secret = join(root, "outside", "secret.txt");
  for (const name of ["escape.md", "escape.txt", "escape.patch", "escape.diff"]) {
    symlinkSync(join("..", "outside", "secret.txt"), join(inbox, name));
  }
  const factory = factoryFor(root);
  await ingestDropFolder(factory);
  await ingestDropFolder(factory);
  assert.equal(factory.store.issues.length, 0);
  assert.equal(factory.patches.size, 0);
  assert.equal(dumped(factory).includes(SECRET), false);
  assert.equal(readFileSync(secret, "utf8"), SECRET);
  for (const name of ["escape.md", "escape.txt", "escape.patch", "escape.diff"]) stillLinked(inbox, name);
  assert.deepEqual(factory.logged.slice().sort(), [
    "not reading escape.diff: links are not read",
    "not reading escape.md: links are not read",
    "not reading escape.patch: links are not read",
    "not reading escape.txt: links are not read",
  ]);
  await assert.rejects(() => factory.ingestPatchFile(join(inbox, "escape.patch"), "escape.patch"), (error) => {
    assert.ok(error instanceof InboxRefusal);
    assert.equal(error.message, "not reading escape.patch: links are not read");
    assert.equal(error.message.includes(SECRET), false);
    return true;
  });
  assert.equal(factory.store.issues.length, 0);
});

test("a symlink whose target is inside the inbox is still refused", { timeout: 5000 }, async () => {
  const { root, inbox } = layout();
  writeFileSync(join(inbox, "kept.md"), "# Kept\n\nkept-body\n");
  symlinkSync("kept.md", join(inbox, "alias.md"));
  const factory = factoryFor(root);
  await ingestDropFolder(factory);
  await ingestDropFolder(factory);
  assert.equal(factory.store.issues.length, 1);
  assert.equal(factory.store.issues[0].title, "Kept");
  assert.equal(factory.store.issues[0].body, "kept-body");
  assert.equal(dumped(factory).includes(SECRET), false);
  stillLinked(inbox, "alias.md");
  assert.equal(factory.logged.length, 1);
  assert.equal(factory.logged[0], "not reading alias.md: links are not read");
});

test("a directory or fifo with an allowed name stays in the inbox", { timeout: 5000 }, async () => {
  const { root, inbox } = layout();
  mkdirSync(join(inbox, "box.md"));
  execFileSync("mkfifo", [join(inbox, "pipe.txt")]);
  const factory = factoryFor(root);
  await ingestDropFolder(factory);
  await ingestDropFolder(factory);
  assert.equal(factory.store.issues.length, 0);
  assert.equal(lstatSync(join(inbox, "box.md")).isDirectory(), true);
  assert.equal(lstatSync(join(inbox, "pipe.txt")).isFIFO(), true);
  assert.deepEqual(factory.logged.slice().sort(), [
    "not reading box.md: not a regular file",
    "not reading pipe.txt: not a regular file",
  ]);
});

test("a path that is not the inbox entry is not read", { timeout: 5000 }, async () => {
  const { root, inbox, outside } = layout();
  writeFileSync(join(inbox, "ok.patch"), "not the secret\n");
  const factory = factoryFor(root);
  const stat = inboxStat(inbox, "../outside/secret.txt");
  assert.equal(stat.ok, false);
  assert.equal(stat.reason, "the path leaves the inbox");
  await assert.rejects(() => factory.ingestPatchFile(join(outside, "secret.txt"), "ok.patch"), (error) => {
    assert.ok(error instanceof InboxRefusal);
    assert.equal(error.message, "not reading ok.patch: the path leaves the inbox");
    assert.equal(error.message.includes(SECRET), false);
    return true;
  });
  assert.equal(factory.store.issues.length, 0);
  assert.equal(readFileSync(join(inbox, "ok.patch"), "utf8"), "not the secret\n");
  assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), SECRET);
});
