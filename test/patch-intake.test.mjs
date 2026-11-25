// Ready-made patches: dropped in the inbox or sent to the API, gated before
// triage, triaged from the patch, then reviewed, merged and landed with
// their author, with no build unless you send one to build.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createHandler } from "../server/http/index.mjs";
import { act, api, app, cloneGit, useFactory, waitFor, waitForState } from "./harness.mjs";

useFactory();

// Commits made with `commit` on a copy of the factory's clone, written as
// one format-patch file with its base.
function formatPatch(commit) {
  const dir = mkdtempSync(join(tmpdir(), "factory-submitter-"));
  try {
    const git = (...args) => execFileSync("git", ["-c", "user.name=Sam Submitter", "-c", "user.email=sam@example.invalid", ...args], { cwd: dir, encoding: "utf8" }).trim();
    git("clone", "--quiet", app.config.cloneDir, ".");
    const base = git("rev-parse", "HEAD");
    commit(dir, git);
    return `${git("format-patch", "--stdout", `--base=${base}`, base)}\n`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const drop = (name, text) => writeFileSync(join(app.store.dir, "inbox", name), text);
const issueTitled = (title) => waitFor(`the issue "${title}"`, async () => (await api("/api/issues")).json.issues.find((issue) => issue.title === title));

test("a format-patch file in the inbox is triaged, skips the build, and lands with its author", async () => {
  drop("submitted.patch", formatPatch((dir, git) => {
    writeFileSync(join(dir, "SUBMITTED.md"), "Sent ready-made.\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "Add a submitted note", "-m", "Written outside the factory.");
  }));
  const found = await issueTitled("Add a submitted note");
  assert.equal(found.type, "patch");
  assert.equal(found.source, "file");
  const issue = (await api(`/api/issues/${found.id}`)).json;
  assert.equal(issue.history[0].to, "queued");
  assert.match(issue.body, /Written outside the factory/);
  assert.equal(issue.has_patch, true, "the submitted patch is the issue's patch before any build");
  assert.equal(issue.patch.base_sha, cloneGit("rev-parse", "HEAD"));
  assert.deepEqual([issue.submitted.file, issue.submitted.base_sha], ["submitted.patch", issue.patch.base_sha]);

  const done = await waitForState(found.id, ["done"], 90000);
  assert.equal(done.title, "Add a submitted note", "triage set the title");
  assert.equal(done.risk, 2, "triage set the risk");
  assert.deepEqual(done.history.filter((entry) => !entry.field).map((entry) => entry.to),
    ["queued", "triaging", "built", "reviewing", "reviewed", "merging", "approved", "landing", "done"]);
  assert.equal(done.runs.some((run) => run.def === "build"), false, "no agent wrote it again");
  assert.equal(done.patch.check, "passed", "the merge step ran the full check");
  assert.equal(done.review.conflicts, "none");
  assert.equal(cloneGit("show", "--name-only", "--format=", done.commit), "SUBMITTED.md");
  assert.equal(cloneGit("log", "-1", "--format=%an <%ae>|%cn", done.commit), "Sam Submitter <sam@example.invalid>|Jaiph Factory");
});

test("a high-risk patch waits for plan approval, which sends it past the build", async () => {
  drop("risky.patch", formatPatch((dir, git) => {
    writeFileSync(join(dir, "RISKY.md"), "Needs a look first.\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "Add a risky note", "-m", "DEMO_HIGH_RISK");
  }));
  const found = await issueTitled("Add a risky note");
  const waiting = await waitForState(found.id, ["plan_review"]);
  assert.equal(waiting.risk, 10);
  assert.equal((await act(found.id, "approve_plan")).status, 200);
  const done = await waitForState(found.id, ["review", "done"], 90000);
  assert.deepEqual(done.history.filter((entry) => !entry.field).map((entry) => entry.to).slice(0, 5), ["queued", "triaging", "plan_review", "built", "reviewing"]);
  assert.equal(done.runs.some((run) => run.def === "build"), false);
});

test("a patch whose base moved is replayed, and a conflict is rebased off the lane", async () => {
  const edit = (line) => formatPatch((dir, git) => {
    writeFileSync(join(dir, "README.md"), `# e2e\n${line}\n`);
    git("commit", "--quiet", "-am", `Say ${line}`);
  });
  const first = edit("first words");
  const second = edit("second words");
  drop("first.patch", first);
  await waitForState((await issueTitled("Say first words")).id, ["done"], 90000);
  drop("second.patch", second);
  const found = await issueTitled("Say second words");
  const done = await waitForState(found.id, ["done", "review"], 90000);
  assert.notEqual(done.submitted.base_sha, done.patch.base_sha, "it was replayed on a newer base");
  assert.ok(done.rebased, "an agent rebased it off the merge lane");
  assert.ok(done.runs.some((run) => run.label === "rebase (off the lane)"));
  assert.match(app.store.readPatch(found.id), /^From: Sam Submitter <sam@example\.invalid>$/m, "the replayed patch keeps its author");
  assert.equal(done.runs.some((run) => run.def === "build"), false);
});

test("a patch that fails the check waits for you, and Send to build has an agent fix it", async () => {
  drop("broken.patch", formatPatch((dir, git) => {
    writeFileSync(join(dir, "FACTORY_DEMO.md"), "- NEEDS_REPAIR\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "Add a broken note");
  }));
  const found = await issueTitled("Add a broken note");
  const stuck = await waitFor("the failed check", async () => {
    const detail = (await api(`/api/issues/${found.id}`)).json;
    return detail.state === "attention" ? detail : null;
  }, 90000);
  assert.equal(stuck.failed_from, "reviewed");
  assert.equal(stuck.patch.check, "failed");
  assert.match(stuck.error, /check command failed[\s\S]*Send to build/);
  assert.equal(stuck.runs.some((run) => run.def === "build"), false, "no agent rewrites it on its own");

  assert.equal((await act(found.id, "send_to_build")).status, 200);
  const done = await waitForState(found.id, ["done"], 90000);
  assert.ok(done.runs.some((run) => run.def === "build"));
  assert.match(cloneGit("show", done.commit), /NEEDS_REPAIR[\s\S]*check repaired/, "the build kept the submitted change and repaired it");
  // An agent changed the submitted code: the factory is the author.
  assert.equal(cloneGit("log", "-1", "--format=%an|%(trailers:key=Co-authored-by,valueonly,separator=)", done.commit), "Jaiph Factory|Sam Submitter <sam@example.invalid>");
});

test("a patch touching .jaiph is refused before triage, with the reason", async () => {
  drop("sneaky.patch", formatPatch((dir, git) => {
    writeFileSync(join(dir, ".jaiph", "note.md"), "agents were here\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "Touch the workflows");
  }));
  const found = await issueTitled("Touch the workflows");
  const issue = await waitFor("the refusal", async () => {
    const detail = (await api(`/api/issues/${found.id}`)).json;
    return detail.state === "attention" ? detail : null;
  });
  assert.match(issue.error, /may not change anything under \.jaiph\/[\s\S]*\.jaiph\/note\.md/);
  assert.match(issue.history.at(-1).note, /refused before triage/);
  assert.deepEqual(issue.runs, [], "no agent ran");
});

test("a multi-mail file whose mails do not apply in sequence is refused", async () => {
  const mails = formatPatch((dir, git) => {
    writeFileSync(join(dir, "ORDER.md"), "one\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "First mail");
    writeFileSync(join(dir, "ORDER.md"), "one\ntwo\n");
    git("commit", "--quiet", "-am", "Second mail");
  });
  // Unnumbered and in the wrong order: the second cannot go first.
  const [one, two] = mails.replace(/\[PATCH \d\/\d\] /g, "").split(/(?=^From [0-9a-f]{40} )/m);
  drop("order.patch", `${two}${one}`);
  const found = await issueTitled("Submitted patch order.patch");
  const issue = (await api(`/api/issues/${found.id}`)).json;
  assert.equal(issue.state, "attention");
  assert.match(issue.error, /order\.patch was refused: mail 1 of 2 does not apply/);
  assert.deepEqual(issue.runs, []);
});

test("the API takes a patch without a token when none is configured", async () => {
  const text = formatPatch((dir, git) => {
    writeFileSync(join(dir, "API.md"), "from the API\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "Send a patch by API", "-m", "DEMO_DECLINE so it stops at triage.");
  });
  const response = await api("/api/issues", { patch: text, name: "api.patch", source: "api", body: "Sent by a script." });
  assert.equal(response.status, 201);
  assert.deepEqual([response.json.type, response.json.title, response.json.source], ["patch", "Send a patch by API", "api"]);
  assert.equal((await api("/api/issues", { patch: "not a patch" })).status, 400);
});

test("with a token configured, a patch is refused without it", async () => {
  const submitted = [];
  const factory = { submitPatch: (fields) => (submitted.push(fields), { id: "I-0001", type: "patch", ...fields }) };
  const config = { host: "127.0.0.1", port: 0, publicHosts: [], token: "patch-secret" };
  const server = createServer(createHandler({ config, factory, store: {} }, { webDir: tmpdir() }));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  config.port = server.address().port;
  try {
    const post = (headers) => fetch(`http://127.0.0.1:${config.port}/api/issues`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ patch: "diff --git a/x b/x\n" }),
    });
    assert.equal((await post({})).status, 401);
    assert.equal(submitted.length, 0);
    assert.equal((await post({ authorization: "Bearer patch-secret" })).status, 201);
    assert.equal(submitted.length, 1);
  } finally {
    server.close();
  }
});
