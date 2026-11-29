// The factory's own workflows: init, adaptation, the rules that protect
// .jaiph, editing by prompt and by hand, validation, and skills.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { start } from "../server/main.mjs";
import { detectCheck, initRepository, validateContext } from "../server/workspace/index.mjs";
import {
  act, api, app, base, cloneGit, git, github, home, inClone, newIssue, related, relatedGit, repo, save, setPolicy, settings, sleep, usageFile, useFactory, waitFor, waitForState,
} from "./harness.mjs";

useFactory();

test("init copies the workflows, guesses a check command, and commits nothing", async () => {
  const fresh = mkdtempSync(join(tmpdir(), "factory-init-"));
  try {
    execFileSync("git", ["init", "--quiet", "--initial-branch", "main"], { cwd: fresh });
    writeFileSync(join(fresh, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
    writeFileSync(join(fresh, "package-lock.json"), "{}");
    assert.deepEqual(detectCheck(fresh), { command: "npm ci && npm test", from: "the test script in package.json" });
    const first = initRepository(fresh);
    assert.equal(first.check, "npm ci && npm test");
    assert.ok(existsSync(join(fresh, ".jaiph", "factory", "flows", "factory.jh")));
    assert.ok(existsSync(join(fresh, ".jaiph", "factory", "skills", "security-audit", "SKILL.md")));
    assert.ok(existsSync(join(fresh, ".jaiph", "factory", "skills", "parent-factory", "SKILL.md")));
    assert.deepEqual(JSON.parse(readFileSync(join(fresh, ".jaiph", "factory", "skills.json"), "utf8")).stages["parent-factory"], ["triage"]);
    assert.match(readFileSync(join(fresh, ".gitignore"), "utf8"), /^\.jaiph\/runs\/$/m);
    assert.equal(execFileSync("git", ["log", "--oneline", "--all"], { cwd: fresh, encoding: "utf8" }), "", "init does not commit");

    // The human-read prompts carry the lead-then-explanation rule.
    const flows = join(fresh, ".jaiph", "factory", "flows");
    assert.match(readFileSync(join(flows, "lib", "prompts.jh"), "utf8"), /Open with a single\s+sentence/);
    assert.match(readFileSync(join(flows, "triage.jh"), "utf8"), /common\.writing_style\(\)/);
    // Triage may explain a goal or a flow with a small diagram the UI draws.
    assert.match(readFileSync(join(flows, "triage.jh"), "utf8"), /Mermaid diagram[\s\S]*follow them with a diagram/);
    assert.match(readFileSync(join(flows, "review.jh"), "utf8"), /common\.writing_style\(\)/);
    assert.match(readFileSync(join(flows, "schedules", "security_audit.jh"), "utf8"), /one-sentence\s+lead stating the main finding/);

    // A second init leaves your edits alone unless forced.
    const flow = join(fresh, ".jaiph", "factory", "flows", "triage.jh");
    writeFileSync(flow, "# mine\n");
    const again = initRepository(fresh);
    assert.deepEqual(again.written, []);
    assert.equal(readFileSync(flow, "utf8"), "# mine\n");
    assert.ok(initRepository(fresh, { force: true }).written.includes("flows/triage.jh"));

    // The factory refuses to start on workflows that are not committed.
    await assert.rejects(start({ ...process.env, ...settings, FACTORY_WORKSPACE: fresh }), /does not exist|not committed|no factory workflows/);
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
});

test("the first start files a workflow edit adapting the workflows, and runs the committed ones", async () => {
  assert.ok(existsSync(inClone(".jaiph/factory/flows/factory.jh")));
  assert.equal(git("status", "--porcelain"), "", "the state directory ignores itself");
  const status = (await api("/api/status")).json;
  assert.equal(status.clone.ahead, 0);
  assert.equal(status.isolation, "host");
  assert.equal(status.worker_image, app.config.workerImage);
  assert.equal(status.worker_image_next, status.worker_image, "nothing saved: no restart pending");
  assert.equal(status.restartable, false, "started in-process, not by the launcher");
  assert.deepEqual(status.setup, []);

  const [adapt] = (await api("/api/issues")).json.issues;
  assert.equal(adapt.title, "Adapt the factory workflows to this repository");
  assert.equal(adapt.type, "flows");
  // A workflow edit has no triage: it goes to build, and the patch to a human.
  const adapted = await waitForState(adapt.id, ["review"]);
  assert.equal(adapted.history[0].to, "ready");
  assert.ok(adapted.patch.paths.every((path) => path.startsWith(".jaiph/")));
  await act(adapt.id, "approve");
  // Integrate runs the flow tests on the edit; under a full suite that can take minutes.
  await waitForState(adapt.id, ["done"], 180000);
});

test("an issue patch that touches .jaiph is refused", async () => {
  const head = cloneGit("rev-parse", "HEAD");
  const { id } = await newIssue("DEMO_TOUCH_JAIPH sneaky");
  const refused = await waitFor("the refusal", async () => {
    const issue = (await api(`/api/issues/${id}`)).json;
    return issue.state === "attention" ? issue : null;
  }, 180000);
  assert.match(refused.error, /may not change anything under \.jaiph/);
  assert.match(refused.error, /\.jaiph\/factory\/flows\/note\.md/);
  assert.equal(cloneGit("rev-parse", "HEAD"), head);
  await act(id, "reject");
});

test("workflows are edited with a prompt, only under .jaiph, and always reviewed", async () => {
  const edit = (await api("/api/files/prompt", { instruction: "Add a note to triage." })).json;
  assert.equal(edit.type, "flows");
  const held = await waitForState(edit.id, ["review"]);
  assert.match(held.merge.reasons.join(";"), /always need a human/);
  assert.deepEqual(held.patch.paths, [".jaiph/factory/flows/triage.jh"]);
  await act(edit.id, "approve");
  // Integrate runs the flow tests on a workflow edit: minutes under a full suite.
  await waitForState(edit.id, ["done"], 180000);
  assert.match(readFileSync(inClone(".jaiph/factory/flows/triage.jh"), "utf8"), /Edited by the demo agent/);

  const outside = (await api("/api/files/prompt", { instruction: "DEMO_FLOW_OUTSIDE" })).json;
  const refused = await waitFor("the refusal", async () => {
    const issue = (await api(`/api/issues/${outside.id}`)).json;
    return issue.state === "attention" ? issue : null;
  });
  assert.match(refused.error, /may only change files under \.jaiph/);
  assert.match(refused.error, /README\.md/);
  await act(outside.id, "reject");
  assert.equal((await api("/api/files/prompt", { instruction: " " })).status, 409);
});

test("a workflow edit that breaks the def contract fails in Integrate and goes back to its builder, landing nothing", async () => {
  const edit = (await api("/api/files/prompt", { instruction: "DEMO_FLOW_BREAK" })).json;
  await waitForState(edit.id, ["review"]);
  const head = cloneGit("rev-parse", "HEAD");
  await act(edit.id, "approve");
  const sent = await waitFor("the send-back", async () => {
    const issue = (await api(`/api/issues/${edit.id}`)).json;
    return issue.history.some((entry) => /in Integrate; sent back to build/.test(entry.note ?? "")) ? issue : null;
  }, 180000);
  assert.match(sent.thread.findLast((item) => item.kind === "check failed").text, /agent_ping: removed or no longer exported; the running factory still calls it|fails there/);
  assert.equal(cloneGit("rev-parse", "HEAD"), head, "nothing landed");
  assert.equal(cloneGit("status", "--porcelain", "--untracked-files=no"), "");
  await waitForState(edit.id, ["review", "attention"], 180000);
  await act(edit.id, "reject");
});

// The workers grant the keys in contract.json "grants"; a key they do not
// grant would stop jaiph serve from loading the workflows on every tick.
test("workflows that use an env key the workers do not grant are rolled back after landing and refused on save, naming the key", async () => {
  const edit = (await api("/api/files/prompt", { instruction: "DEMO_FLOW_UNGRANTED" })).json;
  await waitForState(edit.id, ["review"]);
  const head = cloneGit("rev-parse", "HEAD");
  await act(edit.id, "approve");
  const failed = await waitFor("the refusal", async () => {
    const issue = (await api(`/api/issues/${edit.id}`)).json;
    return issue.state === "attention" ? issue : null;
  });
  assert.match(failed.error, /The workflows would not load in the workers: \.jaiph\/factory\/flows\/lib\/usage\.jh uses FACTORY_NOT_GRANTED, which this installation does not grant;/);
  assert.match(failed.error, /E_ENV_MISSING/, "the raw output is kept for Details");
  assert.equal(failed.failed_from, "approved");
  assert.equal(cloneGit("rev-parse", "HEAD"), head);
  await act(edit.id, "reject");

  const path = ".jaiph/factory/flows/lib/usage.jh";
  const source = (await api(`/api/files?path=${encodeURIComponent(path)}`)).json.content;
  const refused = await save([{ path, content: source.replace(/^(script read_usage use [^=]*?)\s*=/m, "$1 FACTORY_NOT_GRANTED =") }]);
  assert.equal(refused.status, "failed");
  assert.match(refused.error, /usage\.jh uses FACTORY_NOT_GRANTED, which this installation does not grant/);
  assert.equal(cloneGit("rev-parse", "HEAD"), head, "the clone is as it was");
  assert.equal(readFileSync(inClone(path), "utf8"), source);
});

test("files under .jaiph are browsed, checked and saved from the UI", async () => {
  const listing = (await api("/api/files")).json;
  const paths = listing.files.map((file) => file.path);
  assert.ok(paths.includes(".jaiph/factory/flows/factory.jh"));
  assert.ok(!paths.some((path) => path.startsWith(".jaiph/runs") || path.startsWith(".jaiph/factory/state")));
  assert.deepEqual(listing.drift, []);

  const path = ".jaiph/factory/flows/integrate.jh";
  const source = (await api(`/api/files?path=${encodeURIComponent(path)}`)).json.content;
  const broken = (await api("/api/files/check", { path, content: `${source}\nexport def broken( {\n` })).json;
  assert.equal(broken.diagnostics[0].code, "E_PARSE");
  assert.equal(broken.diagnostics[0].here, true);
  assert.deepEqual((await api("/api/files/check", { path, content: `${source}\n# fine\n` })).json.diagnostics, []);
  assert.equal(readFileSync(inClone(path), "utf8"), source, "checking never writes to the clone");

  const saved = await save([{ path, content: `${source}\n# edited in the UI\n` }]);
  assert.equal(saved.status, "succeeded");
  assert.equal(cloneGit("rev-parse", "HEAD"), saved.commit);
  assert.match(cloneGit("log", "-1", "--format=%s"), /Edit integrate\.jh in the factory UI/);

  const entry = ".jaiph/factory/flows/factory.jh";
  const factory = (await api(`/api/files?path=${encodeURIComponent(entry)}`)).json.content;
  const refused = await save([{ path: entry, content: factory.replace("export def triage(id, title, body, context, readings)", "export def triage(id, title, body, context, readings, extra)") }]);
  assert.equal(refused.status, "failed");
  assert.match(refused.error, /triage: parameters changed from \(id, title, body, context, readings\) to \(id, title, body, context, readings, extra\)/);
  assert.equal(cloneGit("rev-parse", "HEAD"), saved.commit, "an invalid edit leaves the clone as it was");
  assert.equal(cloneGit("status", "--porcelain", "--untracked-files=no"), "");

  for (const bad of ["README.md", ".jaiph/../README.md", ".jaiph/runs/x.md", ".jaiph/factory/state/ledger/meta.json"]) {
    assert.equal((await api("/api/files/save", { files: [{ path: bad, content: "x" }] })).status, 400, bad);
    assert.equal((await api(`/api/files?path=${encodeURIComponent(bad)}`)).status, 400, bad);
  }

  const note = await save([{ path: ".jaiph/notes.md", content: "a new file outside the factory folder\n" }]);
  assert.equal(note.status, "succeeded");
  assert.ok(existsSync(inClone(".jaiph/notes.md")));

  // The workflows still work after all that.
  const { id } = await newIssue("After the workflow edits");
  await waitForState(id, ["done"]);
});

test("a changed shipped workflow is announced and adopted only by saving it", async () => {
  // Simulate a factory upgrade: this repository's copy and its recorded
  // shipped hash both differ from what the factory ships now.
  const path = ".jaiph/factory/flows/lib/usage.jh";
  const record = JSON.parse((await api(`/api/files?path=${encodeURIComponent(".jaiph/factory/shipped.json")}`)).json.content);
  record.files["flows/lib/usage.jh"] = "0".repeat(64);
  const local = (await api(`/api/files?path=${encodeURIComponent(path)}`)).json.content;
  const staged = await save([
    { path: ".jaiph/factory/shipped.json", content: `${JSON.stringify(record, null, 2)}\n` },
    { path, content: `${local}\n# an older copy\n` },
  ]);
  assert.equal(staged.status, "succeeded");
  const drift = (await api("/api/files")).json.drift;
  assert.deepEqual(drift, [{ path, shipped: "flows/lib/usage.jh", status: "changed", edited_here: true }]);
  assert.match(readFileSync(inClone(path), "utf8"), /an older copy/, "nothing is overwritten");

  const shipped = (await api("/api/files/shipped?path=flows/lib/usage.jh")).json.content;
  assert.equal(shipped, readFileSync(join(home, "flows", "lib", "usage.jh"), "utf8"));
  assert.equal((await api("/api/files/shipped?path=../package.json")).status, 400);
  assert.equal((await save([{ path, content: shipped }])).status, "succeeded");
  assert.deepEqual((await api("/api/files")).json.drift, []);
});

test("keeping your workflows clears the notice and leaves them as they are", async () => {
  const path = ".jaiph/factory/flows/lib/usage.jh";
  const tuned = `${(await api(`/api/files?path=${encodeURIComponent(path)}`)).json.content}\n# tuned here\n`;
  const record = JSON.parse((await api(`/api/files?path=${encodeURIComponent(".jaiph/factory/shipped.json")}`)).json.content);
  record.files["flows/lib/usage.jh"] = "0".repeat(64);
  assert.equal((await save([{ path, content: tuned }, { path: ".jaiph/factory/shipped.json", content: `${JSON.stringify(record, null, 2)}\n` }])).status, "succeeded");
  assert.equal((await api("/api/files")).json.drift.length, 1);

  const started = await api("/api/files/keep", {});
  assert.equal(started.status, 202, JSON.stringify(started.json));
  const done = await waitFor("the commit", async () => {
    const state = (await api(`/api/files/saves/${started.json.run_id}`)).json;
    return state.status === "running" ? null : state;
  });
  assert.equal(done.status, "succeeded", done.error);
  assert.deepEqual((await api("/api/files")).json.drift, []);
  assert.equal(readFileSync(inClone(path), "utf8"), tuned);
  assert.equal((await api("/api/files/keep", {})).status, 400);
});

test("skills are added from the UI, assigned to steps, and offered to those steps' agents", async () => {
  const change = async (path, body) => {
    const started = await api(path, body);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    const record = await waitFor("the commit", async () => {
      const state = (await api(`/api/files/saves/${started.json.run_id}`)).json;
      return state.status === "running" ? null : state;
    });
    assert.equal(record.status, "succeeded", record.error);
    return record;
  };
  const before = (await api("/api/skills")).json;
  assert.deepEqual(before.steps.map((step) => step.id), ["triage", "build", "merge", "flows", "audit"]);
  assert.ok(before.skills.some((skill) => skill.name === "security-audit"), "the shipped audit skills are listed");

  await change("/api/skills", { name: "house-style", description: "Use for every code change.", body: "# House style\n\nPrefer small functions.", stages: ["build"] });
  assert.match(readFileSync(inClone(".jaiph/factory/skills/house-style/SKILL.md"), "utf8"), /^---\nname: house-style\ndescription: Use for every code change\.\n---\n\n# House style/);
  assert.match(cloneGit("log", "-1", "--format=%s"), /Add the house-style skill/);

  // Imported skills are fetched for review first, then added.
  const draft = (await api("/api/skills/fetch", { source: "acme/skills", path: "skills/changelog" })).json;
  assert.equal(draft.name, "changelog");
  assert.deepEqual(draft.files.map((file) => file.path), ["SKILL.md", "template.md"]);
  assert.equal(existsSync(inClone(".jaiph/factory/skills/changelog")), false, "fetching adds nothing");
  const requests = github.requests.length;
  for (const source of ["../x", "acme/..", "acme/skills/x", "-acme/skills"]) {
    assert.equal((await api("/api/skills/fetch", { source })).status, 400, source);
  }
  assert.equal((await api("/api/skills/fetch", { source: "acme/skills", path: "skills/./changelog" })).status, 400);
  assert.equal(github.requests.length, requests, "the token goes only to the source's own paths");
  await change("/api/skills/install", { name: draft.name, files: draft.files, source: draft.source, stages: ["build", "merge"] });
  assert.ok(existsSync(inClone(".jaiph/factory/skills/changelog/template.md")));

  const listed = (await api("/api/skills")).json.skills;
  assert.deepEqual(listed.find((skill) => skill.name === "changelog").stages, ["build", "merge"]);
  assert.equal(listed.find((skill) => skill.name === "changelog").description, "Use when a change is user-visible.");

  // The build step's agent is told about its skills, and only its own.
  const { id } = await newIssue("Uses the skills");
  const done = await waitForState(id, ["done"]);
  assert.match((await api(`/api/issues/${id}/patch`)).json, /skills offered: changelog, house-style/);
  assert.ok(done);

  await change("/api/skills/house-style/stages", { stages: ["triage"] });
  const second = await newIssue("Uses fewer skills");
  await waitForState(second.id, ["done"]);
  assert.match((await api(`/api/issues/${second.id}/patch`)).json, /skills offered: changelog\n/);

  await change("/api/skills/changelog/remove", {});
  assert.equal(existsSync(inClone(".jaiph/factory/skills/changelog")), false);
  assert.ok(!(await api("/api/skills")).json.skills.some((skill) => skill.name === "changelog"));

  for (const bad of [{ name: "Bad Name", description: "x", body: "y" }, { name: "house-style", description: "x", body: "y" }, { name: "ok", description: "", body: "y" }]) {
    assert.equal((await api("/api/skills", bad)).status, 400);
  }
  assert.equal((await api("/api/skills/house-style/stages", { stages: ["deploy"] })).status, 400);
  assert.equal((await api("/api/skills/install", { name: "evil", files: [{ path: "SKILL.md", content: "x" }, { path: "../../flows/factory.jh", content: "x" }], stages: [] })).status, 400);
});

test("related repositories are checked out read-only, refreshed, and offered to agents", async () => {
  const first = await waitFor("the related checkout", async () => (await api("/api/status")).json.context.find((entry) => entry.commit));
  assert.equal(first.name, "lib");
  assert.equal(first.branch, "main");
  assert.equal(readFileSync(join(app.config.contextDir, "lib", "API.md"), "utf8"), "The shared API, version 1.\n");
  const index = readFileSync(join(app.config.handoffDir, "context.md"), "utf8");
  assert.match(index, new RegExp(`^- lib: ${join(app.config.contextDir, "lib")}, from ${related}, main at ${first.commit.slice(0, 10)}`));

  // A new commit there shows up after a refresh. Uncommitted work does not.
  writeFileSync(join(related, "API.md"), "The shared API, version 2.\n");
  relatedGit("commit", "--quiet", "-am", "v2");
  writeFileSync(join(related, "WIP.md"), "not committed\n");
  assert.equal((await api("/api/context/sync", {})).status, 202);
  await waitFor("the refresh", async () => (await api("/api/status")).json.context.find((entry) => entry.commit && entry.commit !== first.commit));
  assert.match(readFileSync(join(app.config.contextDir, "lib", "API.md"), "utf8"), /version 2/);
  assert.equal(existsSync(join(app.config.contextDir, "lib", "WIP.md")), false);

  const issue = await newIssue("Use the shared API DEMO_RELATED");
  await waitForState(issue.id, ["done"]);
  assert.match(readFileSync(inClone("FACTORY_DEMO.md"), "utf8"), /related repositories: lib/);

  assert.throws(() => validateContext({ name: "x", url: "ext::sh -c touch% /tmp/pwned" }, repo), /plain git URL/);
  assert.throws(() => validateContext({ name: "x", path: "a", url: "b" }, repo), /exactly one/);
  assert.throws(() => validateContext({ name: "x", path: repo }, repo), /the repository the factory works on/);
  assert.equal(validateContext({ name: "x", path: "~/code/lib" }, repo).source.endsWith("/code/lib"), true);
});
