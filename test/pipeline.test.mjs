// The patch pipeline: build, agent review, merge, the gates and guardrails,
// Integrate's replay after the base moves, landing, pulling, and undo.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { start } from "../server/main.mjs";
import { detectCheck, initRepository } from "../server/workspace/index.mjs";
import {
  act, api, app, base, cloneGit, git, github, home, inClone, newIssue, repo, save, setPolicy, settings, sleep, usageFile, useFactory, waitFor, waitForState,
} from "./harness.mjs";

useFactory();

test("a low-risk patch the agent recommends is merged without a human", async () => {
  const { id } = await newIssue("Record the first issue", "Add a line.");
  const done = await waitForState(id, ["done"]);
  assert.equal(done.risk, 2);
  assert.deepEqual([done.tier, done.effort], ["quick", "low"], "triage's choice is kept on the issue");
  assert.equal(done.patch.check, "passed");
  assert.equal(done.patch.files, 1);
  assert.equal(done.review.status, "approve");
  assert.deepEqual(done.merge, { auto: true, reasons: [] });
  assert.equal((await api("/api/status")).json.idle, null, "nothing is left to start, so nothing is explained");
  assert.deepEqual(done.history.filter((entry) => !entry.field).map((entry) => entry.to),
    ["queued", "triaging", "ready", "building", "built", "reviewing", "approved", "merging", "done"]);
  const review = done.runs.find((run) => run.def === "review");
  assert.equal(done.review.run_id, review.run_id, "the agent review reads the builder's patch; Integrate keeps it");
  assert.ok(done.runs.some((run) => run.def === "integrate"));
  assert.equal(cloneGit("log", "-1", "--format=%(trailers:key=Issue,valueonly,separator=)|%(trailers:key=Requested-by,valueonly,separator=)", done.commit), `${id}|inbox`);

  const patch = (await api(`/api/issues/${id}/patch`)).json;
  assert.match(patch, /^From [0-9a-f]{40} /, "the artifact is a git patch");
  assert.match(patch, /\+\+\+ b\/FACTORY_DEMO\.md/);
  assert.equal(cloneGit("rev-parse", "HEAD"), done.commit);
  assert.match(cloneGit("log", "-1", "--format=%an %s"), /Jaiph Factory Record the first issue/);
  assert.match(readFileSync(inClone("FACTORY_DEMO.md"), "utf8"), /built: Record the first issue/);
  assert.equal(existsSync(join(repo, "FACTORY_DEMO.md")), false, "your checkout is never written to");
  assert.equal(existsSync(join(app.config.scratchDir, `build-${id}`)), false, "scratch clones are removed");
});

test("a build moves its work onto commits that landed while it ran", async () => {
  const { id } = await newIssue("DEMO_SLOW Record while the clone moves");
  await waitForState(id, ["building"]);
  const before = (await api("/api/status")).json.policy.auto_land_max_lines;
  assert.equal((await setPolicy({ auto_land_max_lines: before + 1 })).status, 200);
  const moved = cloneGit("rev-parse", "HEAD");
  try {
    const built = await waitFor("the built patch", async () => {
      const issue = (await api(`/api/issues/${id}`)).json;
      return issue.patch?.stage === "built" ? issue : null;
    });
    assert.equal(built.patch.base_sha, moved, "the patch is written against the newest commit, not the one the build started on");
  } finally {
    await setPolicy({ auto_land_max_lines: before });
  }
  await waitForState(id, ["done"]);
});

test("landed work reaches your checkout only when you pull it", async () => {
  assert.ok((await api("/api/status")).json.clone.ahead >= 1);
  assert.equal(existsSync(join(repo, "FACTORY_DEMO.md")), false);
  assert.equal((await api("/api/clone/pull", {})).status, 202);
  await waitFor("the pull", async () => (await api("/api/status")).json.clone.ahead === 0);
  assert.match(readFileSync(join(repo, "FACTORY_DEMO.md"), "utf8"), /Record the first issue/);

  writeFileSync(join(repo, "README.md"), "# e2e\n\nuncommitted\n");
  const { id } = await newIssue("Another small issue");
  await waitForState(id, ["done"]);
  await api("/api/clone/pull", {});
  const refused = await waitFor("the refusal", async () => {
    const pull = (await api("/api/status")).json.clone.pull;
    return pull && !pull.ok ? pull : null;
  });
  assert.match(refused.error, /uncommitted changes/);
  git("checkout", "--", "README.md");
});

test("pulling right after your own commit takes your commit into the clone first", async () => {
  const { id } = await newIssue("Landed before a human commit");
  await waitForState(id, ["done"]);
  writeFileSync(join(repo, "MINE.md"), "a human commit the clone has not taken\n");
  git("add", "MINE.md");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "human commit before pull");
  assert.equal((await api("/api/clone/pull", {})).status, 202);
  const pull = await waitFor("the pull", async () => {
    const clone = (await api("/api/status")).json.clone;
    return clone.pull && !clone.pull.pending && !clone.busy && (clone.ahead === 0 || !clone.pull.ok) ? clone.pull : null;
  });
  assert.equal(pull.ok, true, pull.error);
  assert.ok(existsSync(join(repo, "MINE.md")));
  assert.match(git("log", "--format=%s"), /Landed before a human commit/);
});

test("a build you cancel says so, and a note sends it back to triage", async () => {
  const { id } = await newIssue("Cancel me DEMO_SLOW");
  await waitForState(id, ["building"]);
  await waitFor("the build to be in flight", async () => app.store.state.active.some((entry) => entry.issue === id && entry.stage === "build"));
  assert.equal((await act(id, "cancel")).status, 200);
  const cancelled = await waitForState(id, ["attention"]);
  assert.match(cancelled.error, /^You cancelled this build\. Add a note to send the issue back to triage/);
  assert.equal(cancelled.failed_from, "ready");
  assert.equal(cancelled.history.at(-1).note, "build cancelled by you");

  assert.equal((await act(id, "comment", { text: "Also cover the empty case" })).status, 200);
  assert.equal(app.store.getIssue(id).history.at(-1).note, "sent back to triage");
  // Clean up: the rebuild is slow too, so cancel it before rejecting.
  const again = await waitForState(id, ["building"]);
  assert.equal(again.history.some((entry) => entry.from === "queued" && entry.to === "triaging"), true);
  await waitFor("the rebuild to be in flight", async () => app.store.state.active.some((entry) => entry.issue === id && entry.stage === "build"));
  await act(id, "cancel");
  await waitForState(id, ["attention"]);
  assert.equal((await act(id, "reject")).status, 200);
});

test("the clone takes your new commits before the next merge", async () => {
  writeFileSync(join(repo, "NOTES.md"), "a commit made by a human\n");
  git("add", "NOTES.md");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "human commit");
  const { id } = await newIssue("After a human commit");
  await waitForState(id, ["done"]);
  assert.ok(existsSync(inClone("NOTES.md")));
  assert.match(cloneGit("log", "--format=%s"), /human commit/);
  assert.equal(cloneGit("rev-list", "--merges", "HEAD"), "", "taken without a merge commit");
});

test("a sync conflict is resolved by an agent while the factory's commits are rebased onto yours, keeping history linear", async () => {
  // The factory lands a line in FACTORY_DEMO.md; you add a different line
  // at the same place in your checkout, without shipping first.
  const { id } = await newIssue("Before a conflict");
  const landed = await waitForState(id, ["done"]);
  const path = join(repo, "FACTORY_DEMO.md");
  writeFileSync(path, `${existsSync(path) ? readFileSync(path, "utf8") : ""}- a line written by a human\n`);
  git("add", "FACTORY_DEMO.md");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "human edit of the demo file");
  const mine = git("rev-parse", "HEAD");

  const clone = await waitFor("the rebase", async () => {
    const status = (await api("/api/status")).json.clone;
    return !status.needs_sync && status.sync?.status === "rebased" ? status : null;
  });
  assert.equal(clone.sync_error, "");
  assert.equal(cloneGit("merge-base", "--is-ancestor", mine, "HEAD"), "", "the clone has your commit");
  assert.equal(cloneGit("rev-list", "--merges", `${mine}..HEAD`), "", "no merge commit: history stays linear");
  const merged = readFileSync(inClone("FACTORY_DEMO.md"), "utf8");
  assert.match(merged, /a line written by a human/);
  assert.match(merged, /built: Before a conflict/);
  assert.doesNotMatch(merged, /^(<<<<<<<|=======|>>>>>>>)/m);
  const moved = (await api(`/api/issues/${id}`)).json;
  assert.notEqual(moved.commit, landed.commit, "the landed issue's commit follows the rebase");
  assert.equal(cloneGit("merge-base", "--is-ancestor", moved.commit, "HEAD"), "");
  assert.equal(cloneGit("log", "-1", "--format=%s", moved.commit), "Before a conflict");
});

test("a patch too large to show is kept, flagged, and waits for a human", async () => {
  const { id } = await newIssue("Vendor a big file DEMO_LARGE");
  const issue = await waitForState(id, ["review"]);
  assert.ok(issue.patch.oversize.bytes > issue.patch.oversize.limit);
  assert.equal(issue.patch.oversize.largest[0].path, "vendor/large.js");
  assert.match(issue.merge.reasons.join(" "), /too large to review on the page \(largest: vendor\/large\.js\)/);
  const full = await api(`/api/issues/${id}/patch`);
  assert.equal(full.status, 200, "the whole patch can still be loaded");
  await act(id, "reject");
});

test("a high-risk plan waits for approval, and its patch always comes to a human", async () => {
  const created = await newIssue("Risky change", "DEMO_HIGH_RISK");
  const planned = await waitForState(created.id, ["plan_review"]);
  assert.equal(planned.risk, 10);
  assert.equal((await act(created.id, "approve")).status, 409, "patch approval is not available yet");
  await act(created.id, "approve_plan", { plan: `${planned.plan}\n\n(edited by a human)` });
  const first = await waitForState(created.id, ["review"]);
  assert.match(first.plan, /edited by a human/);
  assert.equal(first.merge.auto, false);
  assert.match(first.merge.reasons.join(";"), /risk 10 is above/);
  assert.equal(first.review.status, "approve");
  const head = cloneGit("rev-parse", "HEAD");

  assert.equal((await act(created.id, "request_changes")).status, 409, "feedback is required");
  await act(created.id, "request_changes", { text: "Also mention the reviewer." });
  const second = await waitForState(created.id, ["review"]);
  assert.equal(second.attempts, 2);
  assert.equal(cloneGit("rev-parse", "HEAD"), head, "nothing lands while a human is deciding");

  await act(created.id, "approve");
  const done = await waitForState(created.id, ["done"]);
  assert.equal(done.merge.auto, false);
  assert.match(readFileSync(inClone("FACTORY_DEMO.md"), "utf8"), /built: Risky change/);
});

test("the reviewing agent rejects a rebuild that drops an earlier change request", async () => {
  await setPolicy({ max_review_fixes: 0 });
  try {
    const { id } = await newIssue("DEMO_FORGET_EARLIER keep every request", "DEMO_HIGH_RISK");
    await waitForState(id, ["plan_review"]);
    await act(id, "approve_plan");
    await waitForState(id, ["review"]);
    const rebuilt = (attempts) => waitFor(`build ${attempts} reviewed`, async () => {
      const issue = (await api(`/api/issues/${id}`)).json;
      return issue.state === "review" && issue.attempts === attempts ? issue : null;
    });
    await act(id, "request_changes", { text: "Record DEMO_REQUIRE:alpha." });
    assert.equal((await rebuilt(2)).review.status, "approve");
    await act(id, "request_changes", { text: "Now record DEMO_REQUIRE:beta too." });
    const dropped = await rebuilt(3);
    assert.equal(dropped.review.status, "reject");
    assert.match(dropped.review.notes, /earlier change request is no longer met: DEMO_REQUIRE:alpha/);
    assert.doesNotMatch(dropped.review.notes, /beta/);
    await act(id, "reject");
  } finally {
    await setPolicy({ max_review_fixes: 2 });
  }
});

test("with automatic merging off, every patch waits for a human", async () => {
  await setPolicy({ auto_land: "off" });
  const { id } = await newIssue("Small but reviewed");
  const waiting = await waitForState(id, ["review"]);
  assert.match(waiting.merge.reasons.join(";"), /turned off/);
  await act(id, "reject");
  await setPolicy({ auto_land: "low" });
  assert.equal((await setPolicy({ auto_land: "always" })).status, 409);
});

test("guardrails send large patches and sensitive paths to a human", async () => {
  const sensitive = await newIssue("DEMO_SENSITIVE bump");
  const held = await waitForState(sensitive.id, ["review"]);
  assert.match(held.merge.reasons.join(";"), /package\.json \(a dependency manifest or lockfile\)/);
  await act(sensitive.id, "reject");

  await setPolicy({ auto_land_max_lines: 1 });
  const big = await newIssue("NEEDS_REPAIR two lines");
  const tooBig = await waitForState(big.id, ["review"]);
  assert.match(tooBig.merge.reasons.join(";"), /2 changed lines is over the limit of 1/);
  await act(big.id, "reject");
  await setPolicy({ auto_land_max_lines: 200 });

});

test("a reviewing agent that says no sends the patch back to build, then to a human", async () => {
  const { id } = await newIssue("DEMO_REVIEW_REJECT polish");
  const held = await waitForState(id, ["review"]);
  assert.equal(held.review.status, "reject");
  assert.match(held.merge.reasons.join(";"), /reviewing agent says "reject"/);
  assert.equal(held.review_fixes, 2, "the default budget is two rounds");
  // The agent review reads each attempt right after its build; nothing is
  // integrated until a patch is approved. Only the attempt that stays
  // rejected waits for a human.
  const attempt = ["build", "review"];
  assert.equal(held.runs.some((run) => run.def === "integrate"), false, "a rejected patch costs no full check");
  const checked = (issue) => issue.runs.filter((run) => attempt.includes(run.def)).map((run) => run.def);
  const rounds = (n) => Array.from({ length: n }, () => attempt).flat();
  assert.deepEqual(checked(held), rounds(3), "each attempt is reviewed, rejected, and goes back to build");
  const sent = held.history.filter((entry) => /sent back to build/.test(entry.note));
  assert.equal(sent.length, 2, "the first two rejections go back to build");
  assert.match(sent.map((entry) => entry.note).join(";"), /round 1 of 2.*round 2 of 2/);
  assert.equal(held.history.filter((entry) => !entry.field && entry.to === "review").length, 1, "only the final rejected attempt waits for a human");
  assert.equal(held.thread.filter((item) => item.kind === "review rejected").length, 2);
  assert.match(held.thread.find((item) => item.kind === "review rejected").text, /demo asked for a rejected review/);

  await act(id, "request_changes", { text: "Try again." });
  const again = await waitFor("two more rounds", async () => {
    const issue = (await api(`/api/issues/${id}`)).json;
    return issue.state === "review" && issue.runs.filter((run) => run.def === "build").length === 6 ? issue : null;
  });
  assert.equal(again.review_fixes, 2, "a human decision starts a fresh budget of two more rounds");
  assert.deepEqual(checked(again), rounds(6), "the fresh budget reviews each attempt the same way");
  assert.equal(again.history.filter((entry) => !entry.field && entry.to === "review").length, 2, "only that budget's last rejection waits for a human");
  await act(id, "reject");
});

test("max_review_fixes of 0 keeps rejected patches with the human", async () => {
  await setPolicy({ max_review_fixes: 0 });
  try {
    const { id } = await newIssue("DEMO_REVIEW_REJECT tidy");
    const held = await waitForState(id, ["review"]);
    assert.equal(held.review_fixes, 0);
    assert.equal(held.runs.filter((run) => run.def === "build").length, 1);
    await act(id, "reject");
  } finally {
    await setPolicy({ max_review_fixes: 2 });
  }
});

test("a rejected workflow edit goes to a human without looping", async () => {
  const edit = (await api("/api/files/prompt", { instruction: "DEMO_REVIEW_REJECT Add a note to triage." })).json;
  const held = await waitForState(edit.id, ["review"]);
  assert.equal(held.review_fixes, 0);
  assert.equal(held.review.status, "reject");
  assert.equal(held.thread.filter((item) => item.kind === "review rejected").length, 0);
  await act(edit.id, "reject");
});

test("a failing check is repaired by the agent before the Check step", async () => {
  const { id } = await newIssue("NEEDS_REPAIR hardening");
  const done = await waitForState(id, ["done"]);
  assert.equal(done.patch.check, "passed");
  assert.match((await api(`/api/issues/${id}/patch`)).json, /check repaired/);
  const build = done.runs.find((run) => run.def === "build");
  const run = (await api(`/api/runs/${encodeURIComponent(build.key)}`)).json;
  assert.equal(run.steps.some((step) => step.name.endsWith("run_check")), false, "Build never runs the full check");
  const tests = run.steps.filter((step) => step.name.endsWith("run_affected"));
  // The def and the script inside it both end in run_affected, so each run
  // shows up twice: the first fails, the last (the retry) passes.
  const passed = tests.map((step) => step.status === 0);
  assert.deepEqual([passed[0], passed.at(-1)], [false, true], "the affected test fails first, the retry passes");
});

test("an approval survives Integrate's replay when it changed nothing, or only the lines around it", async () => {
  await setPolicy({ auto_land: "off" });
  const first = await newIssue("Parallel one");
  const second = await newIssue("Parallel two DEMO_OTHER_FILE");
  const third = await newIssue("Parallel three");
  await waitForState(first.id, ["review"]);
  await waitForState(second.id, ["review"]);
  const thirdReview = await waitForState(third.id, ["review"]);

  await act(first.id, "approve");
  await waitForState(first.id, ["done"]);

  // Touches another file: the replay is clean, so it lands as approved.
  await act(second.id, "approve");
  const clean = await waitForState(second.id, ["done"]);
  assert.equal(clean.history.filter((entry) => entry.to === "review").length, 1);

  // Appends next to the first's line: Integrate's recover resolves the
  // conflict, only the lines around the added one change, and it lands
  // without asking you again.
  await act(third.id, "approve");
  const landed = await waitForState(third.id, ["done"]);
  assert.equal(landed.patch.change_id, thirdReview.patch.change_id);
  assert.equal(landed.history.filter((entry) => entry.to === "review").length, 1, "you were not asked again");
  assert.match(cloneGit("log", "-1", "--format=%(trailers:key=Approved-by,valueonly,separator=)", landed.commit), /human/);
  const text = readFileSync(inClone("FACTORY_DEMO.md"), "utf8");
  assert.match(text, /built: Parallel one/);
  assert.match(text, /built: Parallel three/);
  assert.doesNotMatch(text, /<<<<<<<|>>>>>>>/);
  await setPolicy({ auto_land: "low" });
});

test("Undo drops a commit that has not shipped from the clone, and the issue shows as undone", async () => {
  const { id } = await newIssue("To be undone");
  const done = await waitForState(id, ["done"]);
  assert.equal((await act(id, "undo")).status, 200);
  const undone = await waitForState(id, ["reverted"]);
  assert.equal(undone.reverted_by, "", "no revert commit");
  assert.match(undone.history.at(-1).note, /dropped from the factory's clone before it shipped/);
  assert.throws(() => cloneGit("merge-base", "--is-ancestor", done.commit, "HEAD"), "the commit is gone from the clone's history");
  assert.doesNotMatch(readFileSync(inClone("FACTORY_DEMO.md"), "utf8"), /To be undone/);
});

test("a patched file can be read whole, before and after the patch", async () => {
  const issue = await newIssue("Show the whole file");
  const done = await waitForState(issue.id, ["done"]);
  const read = async (query) => (await api(`/api/issues/${issue.id}/file?${query}`));
  const after = (await read("path=FACTORY_DEMO.md")).json;
  assert.match(after.text, /built: Show the whole file/);
  const before = (await read("path=FACTORY_DEMO.md&side=before")).json;
  assert.ok(before.missing || !/Show the whole file/.test(before.text), "before the patch the line is not there");
  assert.equal((await read("path=README.md")).status, 404, "only files the patch changes can be read");
  assert.equal(done.patch.paths.includes("FACTORY_DEMO.md"), true);
});
