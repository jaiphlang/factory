// How work arrives: the GitHub import example and the API it files through,
// scheduled audits, the drop folder, and what triage does with a request.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { start } from "../server/main.mjs";
import { detectCheck, initRepository } from "../server/workspace/index.mjs";
import {
  act, api, app, base, cloneGit, git, github, gitlab, home, inClone, newIssue, repo, save, setPolicy, settings, sleep, usageFile, useFactory, waitFor, waitForState,
} from "./harness.mjs";

useFactory();

// A change to factory.json is a save run: wait for it to land.
async function saved(path, body) {
  const started = await api(path, body);
  assert.equal(started.status, 202, JSON.stringify(started.json));
  const record = await waitFor("the save", async () => {
    const state = (await api(`/api/files/saves/${started.json.run_id}`)).json;
    return state.status === "running" ? null : state;
  });
  assert.equal(record.status, "succeeded", record.error);
}

test("the GitHub import, an example flow on the host worker, files issues through the API once, marks untrusted authors, and writes back", async () => {
  const suggestions = (await api("/api/schedules")).json.suggestions;
  assert.ok(!suggestions.some((entry) => entry.def === "import_github_issues"), "the factory suggests no integration: it knows none");
  await saved("/api/schedules", {
    id: "github-issues", title: "Check GitHub issues every 15 minutes", cron: "*/15 * * * *", def: "import_github_issues", worker: "host", env: ["GITHUB_TOKEN", "FACTORY_GITHUB_API"],
    args: { project: "acme/widgets", label: "factory", trusted_authors: "maintainer, other", write_back: "yes" }, enabled: false,
  });

  github.issues = [
    { number: 7, title: "Crash on empty input", body: "Steps: run with no arguments.", html_url: "https://github.test/acme/widgets/issues/7", user: { login: "stranger" }, labels: [{ name: "factory" }] },
    { number: 8, title: "Tidy the changelog", body: "", html_url: "https://github.test/acme/widgets/issues/8", user: { login: "maintainer" }, labels: [{ name: "factory" }] },
    { number: 9, title: "A pull request", pull_request: {}, user: { login: "stranger" }, labels: [] },
  ];
  const runImport = async () => {
    const before = (await api("/api/schedules")).json.schedules.find((entry) => entry.id === "github-issues").last?.run_id;
    assert.equal((await api("/api/schedules/github-issues/run", {})).status, 202);
    return waitFor("the import", async () => {
      const schedule = (await api("/api/schedules")).json.schedules.find((entry) => entry.id === "github-issues");
      return !schedule.running && schedule.last && schedule.last.run_id !== before ? schedule.last : null;
    });
  };
  const first = await runImport();
  assert.deepEqual([first.status, first.summary], ["succeeded", "2 issue(s), 2 new"], "the pull request is skipped");
  const call = github.requests.find((request) => request.method === "GET" && request.url.includes("/issues?"));
  assert.match(call.url, /^\/repos\/acme\/widgets\/issues\?/, "the path is built from the checked owner and repo");
  assert.match(call.url, /labels=factory/);
  assert.equal(call.auth, "Bearer test-token");

  const issues = (await api("/api/issues?external=github")).json.issues;
  assert.equal(issues.length, 2);
  const stranger = issues.find((issue) => issue.title === "Crash on empty input");
  const trusted = issues.find((issue) => issue.title === "Tidy the changelog");
  assert.deepEqual(stranger.external, { type: "github", id: "7", url: "https://github.test/acme/widgets/issues/7", trusted: false, project: "acme/widgets", author: "stranger", reported: "" });
  assert.equal(stranger.source, "github");
  assert.equal(trusted.external.trusted, true);
  const strangerDetail = (await api(`/api/issues/${stranger.id}`)).json;
  assert.match(strangerDetail.body, /Imported from https:\/\/github\.test\/acme\/widgets\/issues\/7, opened by stranger/);
  for (const issue of [stranger, trusted]) {
    assert.equal((await api(`/api/issues/${issue.id}`)).json.history[0].to, "queued", "every imported issue starts waiting for triage");
  }

  // The trusted author's issue runs straight through; the next import run reports it.
  const landed = await waitForState(trusted.id, ["done"]);
  assert.equal(landed.merge.auto, true);
  const unreported = (await api("/api/issues?external=github&unreported=1")).json.issues;
  assert.deepEqual(unreported.map((issue) => issue.id), [trusted.id]);
  const landedLine = new RegExp(`landed a change for this issue as commit \`${landed.commit.slice(0, 12)}\``);
  assert.match(unreported[0].outcome, landedLine);
  assert.equal((await runImport()).summary, "2 issue(s), 0 new, 1 reported");
  assert.match(github.comments.find((comment) => comment.number === "8").body, landedLine);
  assert.equal((await api(`/api/issues/${trusted.id}`)).json.external.reported, "done");

  // An untrusted author's issue is triaged and built, but never merges without a human.
  const held = await waitForState(stranger.id, ["review"]);
  assert.match(held.merge.reasons.join(";"), /github issue by stranger, whom the import did not mark trusted/);
  await act(stranger.id, "reject", { text: "Cannot reproduce." });
  await runImport();
  const declined = github.comments.find((comment) => comment.number === "7");
  // An untrusted author gets the fixed sentence only, never the reject note (I-0304).
  assert.match(declined.body, /not working on this issue/);
  assert.doesNotMatch(declined.body, /Cannot reproduce/);

  const again = await runImport();
  assert.equal(again.summary, "2 issue(s), 0 new", "an issue is filed once, and each outcome is reported once");
  assert.equal(github.comments.length, 2);
  const dispatches = app.store.dispatches().filter((entry) => entry.def === "import_github_issues");
  assert.ok(dispatches.length >= 4 && dispatches.every((entry) => entry.kind === "system"), "the import calls no agent and does not use the agent budget");
  await saved("/api/schedules/github-issues/delete", {});
});

test("the GitLab import, an example flow on the host worker, files issues once, comments each outcome, retries a failed note, and never prints the token", async () => {
  const schedule = (write_back) => ({
    id: "gitlab-issues", title: "Check GitLab issues", cron: "*/15 * * * *", def: "import_gitlab_issues", worker: "host", env: ["GITLAB_TOKEN", "FACTORY_GITLAB_API"],
    args: { project: "acme/widgets", label: "factory", trusted_authors: "maintainer", write_back }, enabled: false,
  });
  await saved("/api/schedules", schedule("yes"));
  const issue = (iid, extra = {}) => ({ iid, title: `Issue ${iid}`, description: "Steps.", web_url: `https://gitlab.test/acme/widgets/-/issues/${iid}`, author: { username: "maintainer" }, labels: ["factory"], ...extra });
  gitlab.issues = [issue(7, { author: { username: "stranger" } }), issue(8), issue(9, { source_branch: "fix" })];
  const runImport = async () => {
    const before = (await api("/api/schedules")).json.schedules.find((entry) => entry.id === "gitlab-issues").last?.run_id;
    assert.equal((await api("/api/schedules/gitlab-issues/run", {})).status, 202);
    return waitFor("the import", async () => {
      const entry = (await api("/api/schedules")).json.schedules.find((item) => item.id === "gitlab-issues");
      return !entry.running && entry.last && entry.last.run_id !== before ? entry.last : null;
    });
  };
  const outputs = [];
  const first = await runImport();
  outputs.push(first);
  assert.deepEqual([first.status, first.summary], ["succeeded", "2 issue(s), 2 new"], "the merge request is skipped");
  const list = gitlab.requests.find((request) => request.method === "GET");
  assert.match(list.url, /^\/projects\/acme%2Fwidgets\/issues\?state=opened&order_by=created_at&sort=asc&per_page=50&labels=factory$/);
  assert.equal(list.token, "glpat-test-secret-token");
  const issues = (await api("/api/issues?external=gitlab")).json.issues;
  assert.equal(issues.length, 2);
  const stranger = issues.find((entry) => entry.title === "Issue 7");
  const trusted = issues.find((entry) => entry.title === "Issue 8");
  assert.deepEqual([stranger.external.trusted, trusted.external.trusted, stranger.external.project, trusted.external.id], [false, true, "acme/widgets", "8"]);

  const landed = await waitForState(trusted.id, ["done"]);
  gitlab.failNotes = true;
  const failed = await runImport();
  outputs.push(failed);
  assert.equal(failed.status, "failed");
  assert.equal(gitlab.notes.length, 0);
  assert.equal((await api(`/api/issues/${trusted.id}`)).json.external.reported, "", "a failed note is not marked, so the next run retries");
  gitlab.failNotes = false;
  const told = await runImport();
  outputs.push(told);
  assert.equal(told.summary, "2 issue(s), 0 new, 1 reported");
  assert.deepEqual(gitlab.notes.map((entry) => entry.iid), ["8"]);
  assert.match(gitlab.notes[0].body, new RegExp(`landed a change for this issue as commit \`${landed.commit.slice(0, 12)}\``));
  assert.equal((await api(`/api/issues/${trusted.id}`)).json.external.reported, "done");
  assert.equal((await runImport()).summary, "2 issue(s), 0 new", "each outcome is reported once");
  assert.equal(gitlab.notes.length, 1);

  // With write_back "no" an outcome is only marked: no note is posted.
  await saved("/api/schedules/gitlab-issues/delete", {});
  await saved("/api/schedules", schedule("no"));
  const held = await waitForState(stranger.id, ["review"]);
  await act(held.id, "reject", { text: "Cannot reproduce." });
  const quiet = await runImport();
  outputs.push(quiet);
  assert.equal(quiet.status, "succeeded");
  assert.equal(gitlab.notes.length, 1, "no note was posted");
  assert.equal((await api(`/api/issues/${stranger.id}`)).json.external.reported !== "", true, "it is marked reported");

  const everything = JSON.stringify([outputs, gitlab.notes, (await api("/api/issues")).json]);
  assert.ok(!everything.includes("glpat-test-secret-token"), "the token appears in no output");
  assert.ok(gitlab.requests.every((request) => request.url.startsWith("/projects/acme%2Fwidgets/issues")), "every request used the encoded project path");
  await saved("/api/schedules/gitlab-issues/delete", {});
});

test("an import's project must be a GitHub owner/repo: the flow refuses it before any request", async () => {
  const file = ".jaiph/factory/factory.json";
  const raw = JSON.parse(readFileSync(inClone(file), "utf8"));
  raw.schedules.push({ id: "gh", cron: "0 3 * * *", def: "import_github_issues", worker: "host", args: { project: "../x", label: "factory", write_back: "no" }, enabled: false });
  assert.equal((await save([{ path: file, content: `${JSON.stringify(raw, null, 2)}\n` }])).status, "succeeded");
  await waitFor("the schedule to load", async () => (await api("/api/schedules")).json.schedules.find((entry) => entry.id === "gh"));
  const requests = github.requests.length;
  assert.equal((await api("/api/schedules/gh/run", {})).status, 202);
  const last = await waitFor("the import", async () => {
    const entry = (await api("/api/schedules")).json.schedules.find((item) => item.id === "gh");
    return !entry.running && entry.last ? entry.last : null;
  });
  assert.equal(last.status, "failed");
  assert.match(last.summary, /project must be a GitHub owner\/repo, such as acme\/widgets\./);
  assert.equal(github.requests.length, requests, "no request was sent");
  await saved("/api/schedules/gh/delete", {});
});

test("the factory's API files an outside issue once and refuses a reserved type; the workflows find it in api.json", async () => {
  const external = { type: "tracker", id: "T-1", url: "https://tracker.test/T-1", trusted: false, author: "someone" };
  const first = await api("/api/issues", { title: "From a tracker", body: "DEMO_DECLINE", external });
  assert.equal(first.status, 201);
  assert.equal(first.json.source, "tracker");
  const second = await api("/api/issues", { title: "From a tracker again", body: "DEMO_DECLINE", external });
  assert.deepEqual([second.status, second.json.id], [200, first.json.id], "the same outside issue is filed once");
  for (const type of ["human", "api", "audit", "Bad Type"]) {
    assert.equal((await api("/api/issues", { title: "x", external: { ...external, type } })).status, 400, type);
  }
  assert.equal((await api("/api/issues", { title: "x", external: { ...external, id: "T-2", trusted: "yes" } })).status, 400);
  assert.equal((await api(`/api/issues/${first.json.id}/reported`, { state: "done" })).status, 409, "only its current end state");

  // The host worker's flows read the address and their token from here.
  const file = JSON.parse(readFileSync(join(app.config.stateDir, "api.json"), "utf8"));
  assert.equal(file.url, base);
  assert.equal(file.token, app.config.flowsToken);
});

test("scheduled audits file findings once, for triage, and a rejected one stays rejected", async () => {
  const runAudit = async (id) => {
    assert.equal((await api(`/api/schedules/${id}/run`, {})).status, 202);
    return waitFor(`audit ${id}`, async () => {
      const schedule = (await api("/api/schedules")).json.schedules.find((entry) => entry.id === id);
      return !schedule.running && schedule.last ? schedule.last : null;
    });
  };
  // Paused, so the findings stay where they were filed.
  await api("/api/pause", { paused: true });
  const head = cloneGit("rev-parse", "HEAD");
  const security = await runAudit("security");
  assert.equal(security.status, "succeeded");
  assert.equal(security.filed, 1);
  assert.equal((await runAudit("docs")).filed, 1);
  assert.equal(cloneGit("rev-parse", "HEAD"), head, "an audit changes nothing");

  const findings = (await api("/api/issues")).json.issues.filter((issue) => issue.source.startsWith("audit:"));
  assert.deepEqual(findings.map((issue) => issue.state), ["queued", "queued"], "findings wait for triage, not for a human");
  const finding = findings.find((issue) => issue.source === "audit:security");
  assert.equal(finding.priority, "high");
  assert.equal("severity" in finding, false);
  assert.equal("severity" in (await api(`/api/issues/${finding.id}`)).json, false);
  assert.match(finding.title, /Quote the branch name/);
  assert.equal((await runAudit("security")).filed, 0, "the same root cause is not filed twice");
  assert.equal((await act(finding.id, "accept")).status, 409, "there is nothing to accept");
  await act(finding.id, "reject", { text: "Accepted risk." });
  assert.equal((await runAudit("security")).filed, 0, "a rejected finding stays rejected");
  await api("/api/pause", { paused: false });
  const other = findings.find((issue) => issue.source === "audit:docs");
  // Triaged and built like any issue, but its patch never merges without a human.
  const held = await waitForState(other.id, ["review"]);
  assert.equal(held.merge.auto, false);
  assert.match(held.merge.reasons.join(";"), /filed by the docs audit, and audit findings need a human to approve the patch/);
  await act(other.id, "approve");
  await waitForState(other.id, ["done"]);
});

test("a file dropped into the drop folder becomes an issue for triage", async () => {
  writeFileSync(join(app.store.dir, "inbox", "idea.md"), "# Dropped in by a script\n\nDEMO_DECLINE so it stops at triage.\n");
  const found = await waitFor("the dropped issue", async () =>
    (await api("/api/issues")).json.issues.find((issue) => issue.title === "Dropped in by a script"));
  assert.equal(found.source, "file");
  assert.equal((await api(`/api/issues/${found.id}`)).json.history[0].to, "queued");
  assert.equal(existsSync(join(app.store.dir, "inbox", "idea.md")), false);
});

test("triage can ask a question, and can decline", async () => {
  const asking = await newIssue("Vague request", "DEMO_ASK");
  const asked = await waitForState(asking.id, ["needs_info"]);
  assert.match(asked.question, /Which module/);
  await act(asking.id, "answer", { text: "The parser." });
  await waitForState(asking.id, ["done"]);

  const declined = await newIssue("Off topic", "DEMO_DECLINE");
  assert.equal((await waitForState(declined.id, ["rejected"])).history.at(-1).by, "agent");
});

test("triage can ask with a form, and a bad form leaves the plain question", async () => {
  const formed = await newIssue("Pick a module", "DEMO_FORM");
  const asked = await waitForState(formed.id, ["needs_info"]);
  assert.match(asked.question, /Which module/);
  assert.deepEqual(asked.form.map((field) => field.type), ["radio", "checkbox", "select", "text"]);
  // The page sends the picked answers as text, through the same action as a typed reply.
  await act(formed.id, "answer", { text: "- Which module? server\n- Which checks? unit\n- Tier: deep\n- Anything else? (no answer)" });
  const resumed = await waitForState(formed.id, ["done"]);
  assert.match(resumed.thread.find((entry) => entry.kind === "answer").text, /Which module\? server/);
  assert.equal(resumed.form, null, "the plan clears the form");

  const bad = await newIssue("Pick badly", "DEMO_BAD_FORM");
  const plain = await waitForState(bad.id, ["needs_info"]);
  assert.match(plain.question, /Which module/);
  assert.equal(plain.form, null);
  await act(bad.id, "reject");
});

// A 1×1 PNG.
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("an image can be attached, and triage can split a request into ordered issues", async () => {
  assert.equal((await api("/api/attachments", { data: Buffer.from("<svg onload=alert(1)>").toString("base64") })).status, 400, "only raster images are accepted");
  const uploaded = await api("/api/attachments", { data: PIXEL });
  assert.equal(uploaded.status, 201);
  const { name, ref } = uploaded.json;
  assert.match(ref, /^attachments\/[0-9a-f]{16}\.png$/);
  assert.equal((await api("/api/attachments", { data: PIXEL })).json.name, name, "the same image is stored once");
  const served = await fetch(`${base}/api/attachments/${name}`);
  assert.equal(served.headers.get("content-type"), "image/png");
  assert.equal((await fetch(`${base}/api/attachments/..%2Fstate.json`)).status, 404);

  const request = await newIssue("Two things at once", `DEMO_SPLIT\n\n![mockup](${ref})`);
  const split = await waitForState(request.id, ["split"]);
  assert.equal(split.children.length, 2);
  const [first, second] = split.children;
  assert.equal(existsSync(join(app.config.handoffDir, "attachments", name)), true, "triage got the image as a file");

  // The second part waits for the first, so this covers two pipelines in a row.
  const later = await waitForState(second, ["done"], 180000);
  const earlier = await waitForState(first, ["done"]);
  assert.equal(later.after, first);
  assert.equal(later.parent, request.id);
  assert.ok(later.body.includes(ref), "the image stays in the split issue's request");
  assert.ok(earlier.landed_at < later.landed_at, "the second part is built after the first is done");
  assert.deepEqual(split.related.children.map((child) => child.id), [first, second]);
});

test("triage can fold a request into an issue that is not built yet", async () => {
  const target = await newIssue("Add a retry flag", "DEMO_HIGH_RISK");
  await waitForState(target.id, ["plan_review"]);
  const extra = await newIssue("Also log each retry", `DEMO_COMBINE:${target.id}`);
  const folded = await waitForState(extra.id, ["split"]);
  assert.deepEqual(folded.children, [target.id]);

  const combined = (await api(`/api/issues/${target.id}`)).json;
  assert.match(combined.body, new RegExp(`Added by triage from ${extra.id}`));
  assert.ok(combined.thread.some((entry) => entry.kind === "combined"));
  assert.notEqual(combined.state, "plan_review", "the combined plan went through the gate again (low risk now)");
  await waitForState(target.id, ["done"]);

  // An issue that is already done cannot take more work: the request is
  // planned on its own instead.
  const late = await newIssue("And one more thing", `DEMO_COMBINE:${target.id}`);
  const alone = await waitForState(late.id, ["done"]);
  assert.deepEqual(alone.children, []);
});
