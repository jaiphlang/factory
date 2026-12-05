// Integrate, on the control plane: which approved patches go as one batch,
// what each patch carries (its commit message), and how a finished run
// lands through its bundle on a real git clone: a landed batch, a failed
// one whose passing prefix lands, an unresolved conflict, a patch held back
// because resolving its conflict changed its own lines, a clone that moved
// meanwhile, and the note on patches that no longer apply.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { inspectPatch } from "../core/patch.mjs";
import { Repo } from "../workspace/index.mjs";
import { approvedBy, commitMessage, parseAuthor, requestedBy } from "./commit-message.mjs";
import { Factory } from "./index.mjs";
import { CONFLICT_NOTE, DESIGN_NOTE } from "./integrate-settle.mjs";
import { mergeable } from "./integrate.mjs";
import { updateInPlace } from "../core/recipe.mjs";

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const run = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();

// A clone with a.txt and b.txt on its first commit, a scratch clone of it
// where "Integrate" runs, and an artifacts directory.
function world() {
  const root = mkdtempSync(join(tmpdir(), "factory-integrate-"));
  dirs.push(root);
  const clone = join(root, "clone");
  mkdirSync(clone);
  run(clone, "init", "--quiet", "--initial-branch", "main");
  writeFileSync(join(clone, "a.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(clone, "b.txt"), "x\n");
  run(clone, "add", "-A");
  run(clone, "commit", "--quiet", "-m", "base");
  const scratch = join(root, "scratch");
  run(root, "clone", "--quiet", clone, scratch);
  const artifacts = join(root, "artifacts");
  mkdirSync(join(root, "handoff"));
  mkdirSync(artifacts);
  return { root, clone, scratch, artifacts, base: run(clone, "rev-parse", "HEAD") };
}

// The patch that writes `text` into `file` on the base.
function patchOf(w, file, text) {
  run(w.scratch, "checkout", "--quiet", "--detach", w.base);
  writeFileSync(join(w.scratch, file), text);
  run(w.scratch, "add", "-A");
  run(w.scratch, "commit", "--quiet", "-m", `change ${file}`);
  const patch = `${run(w.scratch, "format-patch", "--stdout", "-1", "HEAD")}\n`;
  run(w.scratch, "checkout", "--quiet", "--detach", w.base);
  return patch;
}

// What the integrate flow does with `patches` in order: one commit each on
// the base, the first `land` of them published as landed.bundle.
function integrate(w, patches, land = patches.length) {
  run(w.scratch, "checkout", "--quiet", "-B", "integrate", w.base);
  const commits = patches.map((text) => {
    writeFileSync(join(w.root, "one.patch"), text);
    run(w.scratch, "am", "--quiet", "-3", join(w.root, "one.patch"));
    return run(w.scratch, "rev-parse", "HEAD");
  });
  rmSync(join(w.artifacts, "landed.bundle"), { force: true });
  if (land) {
    run(w.scratch, "branch", "--force", "landed", commits[land - 1]);
    run(w.scratch, "bundle", "create", "--quiet", join(w.artifacts, "landed.bundle"), `${w.base}..landed`);
  }
  return commits;
}

function factoryFor(w, issues, policy = {}) {
  const patches = new Map();
  const activity = [];
  const store = {
    state: { policy: {}, active: [] },
    listIssues: () => issues,
    getIssue: (id) => issues.find((issue) => issue.id === id) ?? null,
    saveIssue() {},
    update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
    draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
    readPatch: (id) => patches.get(id) ?? null,
    savePatch: (id, text) => patches.set(id, text),
    say(issue, by, kind, text) { issue.thread.push({ by, kind, text }); },
    transition(issue, to, by, note) {
      issue.history.push({ from: issue.state, to, by, note });
      issue.state = to;
    },
    logDispatch: (entry) => activity.push(entry.note),
  };
  const runs = {
    keyForRunId: () => "run",
    artifactFile: (_key, name) => {
      const file = join(w.artifacts, name);
      try {
        return { file, size: execFileSync("wc", ["-c", file], { encoding: "utf8" }).trim().split(/\s+/)[0] * 1 };
      } catch {
        return null;
      }
    },
    readArtifact: (_key, name) => execFileSync("cat", [join(w.artifacts, name)], { encoding: "utf8" }),
  };
  const config = { cloneDir: w.clone, handoffDir: join(w.root, "handoff"), flowsRel: ".jaiph/factory/flows", policy: { max_review_fixes: 2, check_batch: 5, ...policy } };
  const factory = new Factory({ config, store, workers: { for: () => ({ path: (file) => file }) }, runs, repo: new Repo(config) });
  factory.repo.branch = "main";
  factory.defParams = {};
  return { factory, patches, activity };
}

// An approved issue whose stored patch is `text`.
function approved(id, text, patches, fields = {}) {
  const facts = inspectPatch(text);
  patches.set(id, text);
  return {
    id, title: `Title of ${id}`, plan: "### Goal\nDo it.", type: "change", state: "merging", source: "human", priority: "medium", thread: [], history: [], runs: [], review_fixes: 0,
    approved_patch_id: facts.id, approved_change_id: facts.change,
    patch: { id: facts.id, change_id: facts.change, paths: facts.paths, base_sha: "", check: "passed" },
    ...fields,
  };
}

const entryFor = (w, members) => ({ run_id: "run-1", def: "integrate", batch: members.map((issue) => issue.id), patches: members.map((issue) => issue.patch.id), base_sha: w.base });
const result = (w, fields) => ({ result_text: JSON.stringify({ status: "landed", commits: [], base_sha: w.base, failed_id: "", output: "", changed: [], bundle: "landed.bundle", ...fields }), status: "succeeded" });

test("a batch that passed lands as one fast-forward, one commit per issue, in order", async () => {
  const w = world();
  const issues = [];
  const { factory, patches, activity } = factoryFor(w, issues);
  const one = patchOf(w, "a.txt", "one\nTWO\nthree\n");
  const two = patchOf(w, "b.txt", "y\n");
  issues.push(approved("I-1", one, patches), approved("I-2", two, patches));
  const commits = integrate(w, [one, two]);
  await factory.settleIntegrateRun(entryFor(w, issues), result(w, { commits: [{ id: "I-1", commit: commits[0] }, { id: "I-2", commit: commits[1] }] }), "succeeded", "");
  assert.deepEqual(issues.map((issue) => [issue.state, issue.commit]), [["done", commits[0]], ["done", commits[1]]]);
  assert.equal(run(w.clone, "rev-parse", "HEAD"), commits[1]);
  assert.equal(run(w.clone, "status", "--porcelain"), "");
  assert.match(activity.at(-1), /^integrated a batch of 2 \(I-1, I-2\): landed I-1, I-2$/);
});

// A patch whose last file is binary, as git writes it: the literal block
// ends with a blank line, so the text must not be trimmed.
function binaryPatchOf(w, file, bytes) {
  run(w.scratch, "checkout", "--quiet", "--detach", w.base);
  writeFileSync(join(w.scratch, file), bytes);
  run(w.scratch, "add", "-A");
  run(w.scratch, "commit", "--quiet", "-m", `change ${file}`);
  const patch = execFileSync("git", ["format-patch", "--no-signature", "--binary", "--stdout", "-1", "HEAD"], { cwd: w.scratch, encoding: "utf8" });
  run(w.scratch, "checkout", "--quiet", "--detach", w.base);
  return patch;
}

test("a patch that ends in a binary file lands as approved, and its stored text still applies", async () => {
  const w = world();
  const issues = [];
  const { factory, patches } = factoryFor(w, issues);
  const bytes = Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 7919 + 13) % 256));
  const icon = binaryPatchOf(w, "icon.png", bytes);
  assert.ok(icon.endsWith("\n\n"), "git ends the binary block with a blank line");
  issues.push(approved("I-1", icon, patches));
  const commits = integrate(w, [icon]);
  await factory.settleIntegrateRun(entryFor(w, issues), result(w, { commits: [{ id: "I-1", commit: commits[0] }] }), "succeeded", "");
  assert.deepEqual([issues[0].state, issues[0].commit], ["done", commits[0]]);
  assert.equal(run(w.clone, "rev-parse", "HEAD"), commits[0]);
});

test("a failed batch lands the passing prefix; the failing patch goes back to build and the rest stay approved", async () => {
  const w = world();
  const issues = [];
  const { factory, patches } = factoryFor(w, issues);
  const texts = [patchOf(w, "a.txt", "one\nTWO\nthree\n"), patchOf(w, "b.txt", "y\n"), patchOf(w, "c.txt", "new\n")];
  issues.push(...texts.map((text, index) => approved(`I-${index + 1}`, text, patches)));
  const commits = integrate(w, texts, 1);
  const output = "The tests fail once this patch is replayed on the current commit.\n\nb.txt: expected x";
  await factory.settleIntegrateRun(entryFor(w, issues), result(w, { status: "failed", commits: [{ id: "I-1", commit: commits[0] }], failed_id: "I-2", output }), "succeeded", "");
  assert.deepEqual(issues.map((issue) => issue.state), ["done", "ready", "approved"]);
  assert.equal(run(w.clone, "rev-parse", "HEAD"), commits[0]);
  assert.match(issues[1].feedback, /after I-1, and it fails there:[\s\S]*b\.txt: expected x/);
  assert.match(issues[1].history.at(-1).note, /the tests fail on this patch in Integrate; sent back to build \(round 1 of 2\)/);
  assert.equal(issues[1].approved_patch_id, "");
  assert.match(issues[2].history.at(-1).note, /waits for the next Integrate/);
});

test("a check killed by a signal leaves the batch approved, uses no fix round and says so once; repeated kills stop", async () => {
  const w = world();
  const issues = [];
  const { factory, patches, activity } = factoryFor(w, issues);
  issues.push(approved("I-1", patchOf(w, "a.txt", "1\n"), patches), approved("I-2", patchOf(w, "b.txt", "2\n"), patches));
  const output = "The check was killed by SIGTERM, not by a failing test. Its last lines:\n\nTerminated";
  const killed = () => result(w, { status: "interrupted", output });
  await factory.settleIntegrateRun(entryFor(w, issues), killed(), "succeeded", "");
  assert.deepEqual(issues.map((issue) => issue.state), ["approved", "approved"]);
  assert.deepEqual(issues.map((issue) => issue.review_fixes), [0, 0]);
  assert.equal(factory.batchOff, w.base);
  assert.deepEqual(await factory.nextBatch(issues), [issues[0]], "each patch alone next time");
  assert.equal(activity.filter((note) => /SIGTERM/.test(note)).length, 1);
  for (const round of [2, 3]) {
    issues[0].state = "merging";
    await factory.settleIntegrateRun(entryFor(w, [issues[0]]), killed(), "succeeded", "");
    assert.equal(issues[0].state, "approved", `kill ${round}`);
  }
  issues[0].state = "merging";
  await factory.settleIntegrateRun(entryFor(w, [issues[0]]), killed(), "succeeded", "");
  assert.equal(issues[0].state, "attention");
  assert.match(issues[0].error, /killed by SIGTERM 3 times in a row/);
  assert.equal(issues[0].review_fixes, 0);
});

test("an unresolved conflict lands the prefix and sends the patch back to build; a submitted patch waits for you", async () => {
  const w = world();
  const issues = [];
  const { factory, patches } = factoryFor(w, issues);
  const one = patchOf(w, "a.txt", "one\nTWO\nthree\n");
  const two = patchOf(w, "a.txt", "one\n2\nthree\n");
  issues.push(approved("I-1", one, patches), approved("I-2", two, patches, { type: "patch" }));
  const commits = integrate(w, [one]);
  await factory.settleIntegrateRun(entryFor(w, issues), result(w, { status: "unresolved", commits: [{ id: "I-1", commit: commits[0] }], failed_id: "I-2", output: "the conflicts could not be resolved automatically" }), "succeeded", "");
  assert.deepEqual(issues.map((issue) => issue.state), ["done", "attention"]);
  assert.equal(issues[1].failed_from, "approved");
  assert.match(issues[1].error, /could not resolve this patch's conflict[\s\S]*Send to build/);
});

test("a patch whose conflict resolution changed its own lines goes back to the agent review with the replayed patch", async () => {
  const w = world();
  const issues = [];
  const { factory, patches } = factoryFor(w, issues);
  const one = patchOf(w, "a.txt", "one\nTWO\nthree\n");
  const two = patchOf(w, "a.txt", "one\n2\nthree\n");
  issues.push(approved("I-1", one, patches), approved("I-2", two, patches), approved("I-3", patchOf(w, "b.txt", "y\n"), patches));
  const commits = integrate(w, [one]);
  const replayed = patchOf(w, "a.txt", "one\nTWO and 2\nthree\n");
  writeFileSync(join(w.artifacts, "I-2.replayed.patch"), replayed);
  await factory.settleIntegrateRun(entryFor(w, issues), result(w, { commits: [{ id: "I-1", commit: commits[0] }], changed: [{ id: "I-2", patch: "I-2.replayed.patch" }] }), "succeeded", "");
  assert.deepEqual(issues.map((issue) => issue.state), ["done", "built", "approved"]);
  assert.equal(patches.get("I-2"), replayed);
  assert.equal(issues[1].patch.base_sha, commits[0]);
  assert.equal(issues[1].review, null);
  assert.equal(issues[1].approved_patch_id, "");
  assert.match(issues[1].thread.at(-1).text, /changed this patch's own added or removed lines[\s\S]*goes back to the agent review/);
});

test("the host lands only what was approved: a commit that is not the approved change is held back for review", async () => {
  const w = world();
  const issues = [];
  const { factory, patches } = factoryFor(w, issues);
  const one = patchOf(w, "a.txt", "one\nTWO\nthree\n");
  issues.push(approved("I-1", one, patches));
  const commits = integrate(w, [patchOf(w, "a.txt", "one\nsomething else\nthree\n")]);
  await factory.settleIntegrateRun(entryFor(w, issues), result(w, { commits: [{ id: "I-1", commit: commits[0] }] }), "succeeded", "");
  assert.equal(issues[0].state, "built");
  assert.equal(run(w.clone, "rev-parse", "HEAD"), w.base, "nothing landed");
});

test("a clone that moved while integrating lands nothing, and the batch is integrated again", async () => {
  const w = world();
  const issues = [];
  const { factory, patches, activity } = factoryFor(w, issues);
  const one = patchOf(w, "a.txt", "one\nTWO\nthree\n");
  issues.push(approved("I-1", one, patches));
  const commits = integrate(w, [one]);
  writeFileSync(join(w.clone, "b.txt"), "synced\n");
  run(w.clone, "commit", "--quiet", "-am", "a sync");
  const moved = run(w.clone, "rev-parse", "HEAD");
  await factory.settleIntegrateRun(entryFor(w, issues), result(w, { commits: [{ id: "I-1", commit: commits[0] }] }), "succeeded", "");
  assert.equal(issues[0].state, "approved");
  assert.equal(run(w.clone, "rev-parse", "HEAD"), moved);
  assert.match(activity.at(-1), /the clone moved while it was integrated/);
});

test("a bundle that does not hold the commits Integrate returned lands nothing and waits for you", async () => {
  const w = world();
  const issues = [];
  const { factory, patches } = factoryFor(w, issues);
  const texts = [patchOf(w, "a.txt", "one\nTWO\nthree\n"), patchOf(w, "b.txt", "y\n")];
  issues.push(...texts.map((text, index) => approved(`I-${index + 1}`, text, patches)));
  const commits = integrate(w, texts, 1);
  await factory.settleIntegrateRun(entryFor(w, issues), result(w, { commits: [{ id: "I-1", commit: commits[0] }, { id: "I-2", commit: commits[1] }] }), "succeeded", "");
  assert.deepEqual(issues.map((issue) => issue.state), ["attention", "attention"]);
  assert.match(issues[0].error, /does not hold exactly the commits/);
  assert.equal(run(w.clone, "rev-parse", "HEAD"), w.base);
});

test("after a landing, a waiting patch that no longer applies gets one note, and nothing else changes", async () => {
  const w = world();
  const issues = [];
  const { factory, patches } = factoryFor(w, issues);
  const one = patchOf(w, "a.txt", "one\nTWO\nthree\n");
  const clash = patchOf(w, "a.txt", "one\n2\nthree\n");
  const fine = patchOf(w, "b.txt", "y\n");
  issues.push(approved("I-1", one, patches));
  const waiting = { ...approved("I-2", clash, patches), state: "review" };
  const clean = { ...approved("I-3", fine, patches), state: "built" };
  issues.push(waiting, clean);
  const commits = integrate(w, [one]);
  await factory.settleIntegrateRun(entryFor(w, [issues[0]]), result(w, { commits: [{ id: "I-1", commit: commits[0] }] }), "succeeded", "");
  assert.equal(waiting.state, "review");
  assert.deepEqual(waiting.thread.map((entry) => entry.text), [CONFLICT_NOTE]);
  assert.deepEqual(clean.thread, []);
  await factory.noteConflicts();
  assert.equal(waiting.thread.length, 1, "said once per patch");
});

test("a run that did not finish puts a batch back with each patch alone next time; one patch waits for you", async () => {
  const w = world();
  const issues = [];
  const { factory, patches } = factoryFor(w, issues);
  issues.push(approved("I-1", patchOf(w, "a.txt", "1\n"), patches), approved("I-2", patchOf(w, "b.txt", "2\n"), patches));
  await factory.settleIntegrateRun(entryFor(w, issues), { status: "failed", result_text: "" }, "failed", "boom");
  assert.deepEqual(issues.map((issue) => issue.state), ["approved", "approved"]);
  assert.equal(factory.batchOff, w.base);
  assert.deepEqual(await factory.nextBatch(issues), [issues[0]], "alone until the next landing");
  issues[1].state = "merging";
  await factory.settleIntegrateRun(entryFor(w, [issues[1]]), { status: "failed", result_text: "" }, "failed", "boom");
  assert.equal(issues[1].state, "attention");
});

test("an integrate stopped over its budget: a batch goes back with each patch alone, one patch waits for you", async () => {
  const w = world();
  const issues = [];
  const { factory, patches } = factoryFor(w, issues);
  issues.push(approved("I-1", patchOf(w, "a.txt", "1\n"), patches), approved("I-2", patchOf(w, "b.txt", "2\n"), patches));
  const batch = { ...entryFor(w, issues), cancelled_by: { caller: "budget", reason: "over its 90-minute budget" } };
  await factory.settleIntegrateRun(batch, { status: "cancelled", result_text: "" }, "cancelled", "");
  assert.deepEqual(issues.map((issue) => issue.state), ["approved", "approved"]);
  assert.equal(factory.batchOff, w.base);
  issues[0].state = "merging";
  const lone = { ...entryFor(w, [issues[0]]), cancelled_by: { caller: "budget", reason: "over its 45-minute budget" } };
  await factory.settleIntegrateRun(lone, { status: "cancelled", result_text: "" }, "cancelled", "");
  assert.equal(issues[0].state, "attention");
  assert.equal(issues[0].failed_from, "approved", "Retry integrates it again; it does not go back to the build");
  assert.match(issues[0].error, /Integrate ran over its 45-minute budget, so the factory stopped it and did not retry/);
});

test("the batch is approved patches in landing order; a workflow change goes alone; a submitted patch waits for its after", async () => {
  const w = world();
  const issues = [
    { id: "I-1", state: "approved", priority: "low", patch: { paths: ["a"] } },
    { id: "I-2", state: "approved", priority: "high", patch: { paths: ["b"] } },
    { id: "I-3", state: "review", priority: "high", patch: { paths: ["c"] } },
    { id: "I-4", state: "approved", priority: "medium", type: "patch", after: "I-9", patch: { paths: ["d"] } },
    { id: "I-9", state: "ready" },
  ];
  const { factory } = factoryFor(w, issues);
  assert.deepEqual((await mergeable(factory, issues)).map((issue) => issue.id), ["I-2", "I-1"]);
  assert.deepEqual((await factory.nextBatch(issues)).map((issue) => issue.id), ["I-2", "I-1"]);
  issues[1].patch.paths = [".jaiph/factory/flows/build.jh"];
  assert.deepEqual((await factory.nextBatch(issues)).map((issue) => issue.id), ["I-2"]);
  issues[1].state = "done";
  issues[0].type = "flows";
  assert.deepEqual((await factory.nextBatch(issues)).map((issue) => issue.id), ["I-1"]);
});

test("the commit message names the user who approved, and a hostile name cannot add trailer lines", () => {
  const factory = { store: { getIssue: () => null } };
  const message = (by) => commitMessage(factory, { id: "I-1", title: "Fix", source: "human", history: [{ to: "approved", by }] });
  assert.match(message("alice"), /\nApproved-by: alice$/);
  assert.match(message("user:build"), /\nApproved-by: user:build$/);
  assert.match(message("token"), /\nApproved-by: token$/);
  assert.match(message("parent"), /\nApproved-by: parent factory$/);
  const hostile = message("mallory\nApproved-by: root\r\nBuilt-by: claude:opus\n\nbody");
  assert.deepEqual(hostile.split("\n").filter((line) => /^[A-Za-z-]+: /.test(line)).map((line) => line.split(": ")[0]), ["Issue", "Requested-by", "Approved-by"]);
  assert.equal(hostile.split("\n").length, 5, "the title, a blank line and three trailers");
});

test("the commit message carries the title and who asked, approved and built it", () => {
  const issue = { id: "I-0258", title: "Fix  the parser", source: "human", history: [{ to: "approved", by: "human" }], built_by: "claude:opus" };
  const factory = { store: { getIssue: () => null } };
  assert.equal(commitMessage(factory, issue), "Fix the parser\n\nIssue: I-0258\nRequested-by: inbox\nApproved-by: human\nBuilt-by: claude:opus");
  assert.equal(requestedBy(factory, { source: "api" }), "api");
  assert.equal(requestedBy(factory, { source: "audit:docs" }), "audit:docs");
  assert.equal(requestedBy(factory, { source: "github", external: { type: "github", author: "octo" } }), "github:octo");
  assert.equal(requestedBy(factory, { source: "factory" }), "unknown");
  assert.equal(approvedBy({ history: [{ to: "approved", by: "agent" }] }), "", "the gates approved it: no Approved-by");
  assert.deepEqual(parseAuthor("Ops Bot <ops@example.com>"), { name: "Ops Bot", email: "ops@example.com" });
  assert.equal(parseAuthor("nobody"), null);
});

test("the patch Integrate gets is authored by Jaiph Factory, or commit_author, with the trailers", async () => {
  const w = world();
  const issues = [];
  const { factory, patches } = factoryFor(w, issues);
  const issue = { ...approved("I-1", patchOf(w, "a.txt", "one\nTWO\nthree\n"), patches), state: "approved" };
  issue.patch.base_sha = w.base;
  issues.push(issue);
  let sent = null;
  factory.dispatch = async (def, args, link) => {
    sent = { def, args, link };
    return { run_id: "run-9" };
  };
  await factory.startIntegrate([issue]);
  assert.equal(sent.def, "integrate");
  assert.deepEqual(Object.keys(sent.args), ["ids", "patches", "plans", "base_sha", "tier", "effort"]);
  assert.equal(sent.args.base_sha, w.base);
  assert.equal(sent.link.base_sha, w.base);
  assert.equal(issue.state, "merging");
  const mail = execFileSync("cat", [sent.args.patches], { encoding: "utf8" });
  assert.match(mail, /^From: Jaiph Factory <no-reply@jaiph\.org>$/m);
  assert.match(mail, /^Subject: \[PATCH\] Title of I-1$/m);
  assert.match(mail, /^Issue: I-1\nRequested-by: inbox$/m);
  assert.equal(inspectPatch(mail).id, issue.patch.id, "the change itself is the same");
  factory.config.commitAuthor = "Ops Bot <ops@example.com>";
  issue.state = "approved";
  await factory.startIntegrate([issue]);
  assert.match(execFileSync("cat", [sent.args.patches], { encoding: "utf8" }), /^From: Ops Bot <ops@example\.com>$/m);
});

// Settles the Integrate run `entry` through settle(), with a worker that has finished it.
function settling(w, issues, finished) {
  const made = factoryFor(w, issues);
  const { factory } = made;
  factory.store.state.active = [];
  factory.store.saveState = () => {};
  factory.store.removeActive = (id) => { factory.store.state.active = factory.store.state.active.filter((item) => item.run_id !== id); };
  factory.workers = { byRun: () => ({ getRun: async () => finished }) };
  return made;
}

test("a result that settles while a save is writing the clone waits, then lands once the save ends without moving it", async () => {
  const w = world();
  const issues = [];
  const one = patchOf(w, "a.txt", "one\nTWO\nthree\n");
  const commits = integrate(w, [one]);
  const { factory, patches } = settling(w, issues, result(w, { commits: [{ id: "I-1", commit: commits[0] }] }));
  issues.push(approved("I-1", one, patches));
  const entry = { ...entryFor(w, issues), lane: true };
  factory.store.state.active.push(entry, { run_id: "save-1", def: "save_files", lane: true });
  // The save has staged its files and not committed yet.
  writeFileSync(join(w.clone, "c.txt"), "saved\n");
  run(w.clone, "add", "c.txt");
  await factory.settle(entry);
  assert.equal(issues[0].state, "merging", "kept, not sent to Needs attention");
  assert.ok(factory.store.state.active.includes(entry), "still active, so a restart settles it again");
  // The save ends without moving the clone: its staged files are gone.
  run(w.clone, "reset", "--quiet", "--hard");
  await factory.store.removeActive("save-1");
  await factory.settle(entry);
  assert.equal(issues[0].state, "done");
  assert.equal(run(w.clone, "rev-parse", "HEAD"), commits[0]);
});

test("a result whose save moved the clone is integrated again, not landed", async () => {
  const w = world();
  const issues = [];
  const one = patchOf(w, "a.txt", "one\nTWO\nthree\n");
  const commits = integrate(w, [one]);
  const { factory, patches, activity } = settling(w, issues, result(w, { commits: [{ id: "I-1", commit: commits[0] }] }));
  issues.push(approved("I-1", one, patches));
  const entry = { ...entryFor(w, issues), lane: true };
  factory.store.state.active.push(entry, { run_id: "save-1", def: "save_files", lane: true });
  writeFileSync(join(w.clone, "c.txt"), "saved\n");
  run(w.clone, "add", "c.txt");
  await factory.settle(entry);
  run(w.clone, "commit", "--quiet", "-m", "save");
  const moved = run(w.clone, "rev-parse", "HEAD");
  await factory.store.removeActive("save-1");
  await factory.settle(entry);
  assert.equal(issues[0].state, "approved");
  assert.equal(run(w.clone, "rev-parse", "HEAD"), moved);
  assert.match(activity.at(-1), /the clone moved while it was integrated/);
});

test("a dirty clone with no writer running is still refused", async () => {
  const w = world();
  const issues = [];
  const one = patchOf(w, "a.txt", "one\nTWO\nthree\n");
  const commits = integrate(w, [one]);
  const { factory, patches } = settling(w, issues, result(w, { commits: [{ id: "I-1", commit: commits[0] }] }));
  issues.push(approved("I-1", one, patches));
  const entry = { ...entryFor(w, issues), lane: true };
  factory.store.state.active.push(entry);
  writeFileSync(join(w.clone, "b.txt"), "stray\n");
  await factory.settle(entry);
  assert.equal(issues[0].state, "attention");
  assert.match(issues[0].error, /the factory's clone has uncommitted changes/);
});

// A batch of one patch for `file`, landed with the given design_skipped flag;
// returns the issue and the activity log.
async function landWith(file, skipped) {
  const w = world();
  const issues = [];
  const { factory, patches, activity } = factoryFor(w, issues);
  mkdirSync(join(w.scratch, "web"), { recursive: true });
  const text = patchOf(w, file, "x\n");
  issues.push(approved("I-1", text, patches));
  const commits = integrate(w, [text]);
  await factory.settleIntegrateRun(entryFor(w, issues), result(w, { commits: [{ id: "I-1", commit: commits[0] }], design_skipped: skipped }), "succeeded", "");
  return { issue: issues[0], activity };
}

test("a skipped design pixel test with a design file changed puts a note on the issue and in the log", async () => {
  const { issue, activity } = await landWith("web/styles.css", true);
  assert.equal(issue.state, "done");
  assert.ok(issue.thread.some((item) => item.text === DESIGN_NOTE));
  assert.match(activity.at(-1), /design pixel test skipped \(no Chrome\); docs\/design\/design\.png not verified/);
});

test("no design note when the pixel test ran, or when no design file changed", async () => {
  const ran = await landWith("web/styles.css", false);
  assert.equal(ran.issue.thread.length, 0);
  assert.doesNotMatch(ran.activity.at(-1), /design pixel/);
  const other = await landWith("web/app.js", true);
  assert.equal(other.issue.state, "done");
  assert.equal(other.issue.thread.length, 0);
  assert.doesNotMatch(other.activity.at(-1), /design pixel/);
});
