// Ready-made patches: dropped in the inbox or sent to the API, gated before
// triage, triaged from the patch, then reviewed and integrated with their
// author, with no build unless you send one to build.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createHandler } from "../server/http/index.mjs";
import { act, api, app, cloneGit, setPolicy, useFactory, waitFor, waitForState } from "./harness.mjs";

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
  assert.equal(done.safety, 9, "triage set the safety");
  assert.deepEqual(done.history.filter((entry) => !entry.field).map((entry) => entry.to),
    ["queued", "triaging", "built", "reviewing", "approved", "merging", "done"]);
  assert.equal(done.runs.some((run) => run.def === "build"), false, "no agent wrote it again");
  assert.ok(done.runs.some((run) => run.def === "integrate"), "Integrate ran the full check and landed it");
  assert.equal(cloneGit("show", "--name-only", "--format=", done.commit), "SUBMITTED.md");
  assert.equal(cloneGit("log", "-1", "--format=%an <%ae>|%cn", done.commit), "Sam Submitter <sam@example.invalid>|Jaiph Factory");
});

test("a low-safety patch waits for plan approval, which sends it past the build", async () => {
  drop("risky.patch", formatPatch((dir, git) => {
    writeFileSync(join(dir, "RISKY.md"), "Needs a look first.\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "Add a risky note", "-m", "DEMO_LOW_SAFETY");
  }));
  const found = await issueTitled("Add a risky note");
  const waiting = await waitForState(found.id, ["plan_review"]);
  assert.equal(waiting.safety, 1);
  assert.equal((await act(found.id, "approve_plan")).status, 200);
  const done = await waitForState(found.id, ["review", "done"], 90000);
  assert.deepEqual(done.history.filter((entry) => !entry.field).map((entry) => entry.to).slice(0, 5), ["queued", "triaging", "plan_review", "built", "reviewing"]);
  assert.equal(done.runs.some((run) => run.def === "build"), false);
});

test("a patch whose base moved is replayed by Integrate, which resolves its conflict and keeps its author", async () => {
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
  const done = await waitForState(found.id, ["done"], 90000);
  assert.equal(cloneGit("show", `${done.commit}:README.md`), "# e2e\nfirst words\nsecond words", "the conflict was resolved keeping both sides");
  assert.equal(cloneGit("log", "-1", "--format=%an <%ae>|%s|%(trailers:key=Issue,valueonly,separator=)", done.commit), `Sam Submitter <sam@example.invalid>|Say second words|${found.id}`);
  assert.equal(done.runs.some((run) => run.def === "build"), false);
});

test("a patch that fails the tests in Integrate waits for you, and Send to build has an agent fix it", async () => {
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
  assert.equal(stuck.failed_from, "approved");
  assert.match(stuck.error, /fails there[\s\S]*repair line missing[\s\S]*Send to build/);
  assert.equal(stuck.runs.some((run) => run.def === "build"), false, "no agent rewrites it on its own");

  assert.equal((await act(found.id, "send_to_build")).status, 200);
  const done = await waitForState(found.id, ["done"], 90000);
  assert.ok(done.runs.some((run) => run.def === "build"));
  assert.match(cloneGit("show", done.commit), /NEEDS_REPAIR[\s\S]*check repaired/, "the build kept the submitted change and repaired it");
  // An agent changed the submitted code: the factory is the author.
  assert.equal(cloneGit("log", "-1", "--format=%an|%(trailers:key=Co-authored-by,valueonly,separator=)", done.commit), "Jaiph Factory|Sam Submitter <sam@example.invalid>");
});

test("a batch whose second patch fails the tests lands the first; the failing one waits for you", async () => {
  assert.equal((await setPolicy({ auto_land: "off" })).status, 200);
  try {
    drop("good.patch", formatPatch((dir, git) => {
      writeFileSync(join(dir, "GOOD.md"), "Fine.\n");
      git("add", "-A");
      git("commit", "--quiet", "-m", "Add a good note");
    }));
    drop("bad.patch", formatPatch((dir, git) => {
      writeFileSync(join(dir, "FACTORY_DEMO.md"), "- NEEDS_REPAIR again\n");
      git("add", "-A");
      git("commit", "--quiet", "-m", "Add a bad note");
    }));
    const good = await issueTitled("Add a good note");
    const bad = await issueTitled("Add a bad note");
    await waitForState(good.id, ["review"], 90000);
    await waitForState(bad.id, ["review"], 90000);
    await api("/api/pause", { paused: true });
    assert.equal((await act(good.id, "approve")).status, 200);
    assert.equal((await act(bad.id, "approve")).status, 200);
    await api("/api/pause", { paused: false });
    const landed = await waitForState(good.id, ["done"], 90000);
    const stuck = await waitFor("the failing patch", async () => {
      const detail = (await api(`/api/issues/${bad.id}`)).json;
      return detail.state === "attention" ? detail : null;
    }, 90000);
    const run = landed.runs.find((item) => item.def === "integrate");
    assert.ok(stuck.runs.some((item) => item.run_id === run.run_id), "one Integrate run took both");
    assert.match(stuck.error, /it fails there[\s\S]*repair line missing/);
    assert.equal(cloneGit("rev-parse", "HEAD"), landed.commit, "the passing patch landed, the failing one did not");
    await act(bad.id, "reject");
  } finally {
    await setPolicy({ auto_land: "low" });
  }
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
