// How work arrives: the GitHub connector, scheduled audits, the drop
// folder, and what triage does with a request.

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

test("the GitHub connector imports labelled issues once and reports back", async () => {
  github.issues = [
    { number: 7, title: "Crash on empty input", body: "Steps: run with no arguments.", html_url: "https://github.test/acme/widgets/issues/7", user: { login: "stranger" }, labels: [{ name: "factory" }] },
    { number: 8, title: "Tidy the changelog", body: "", html_url: "https://github.test/acme/widgets/issues/8", user: { login: "maintainer" }, labels: [{ name: "factory" }] },
    { number: 9, title: "A pull request", pull_request: {}, user: { login: "stranger" }, labels: [] },
  ];
  const runImport = async () => {
    assert.equal((await api("/api/connectors/issues/run", {})).status, 202);
    return waitFor("the import", async () => {
      const connector = (await api("/api/connectors")).json.connectors[0];
      return !connector.running && connector.last ? connector.last : null;
    });
  };
  const first = await runImport();
  assert.deepEqual([first.status, first.found, first.filed], ["succeeded", 2, 2], "the pull request is skipped");
  const call = github.requests.find((request) => request.method === "GET" && request.url.includes("/issues?"));
  assert.match(call.url, /labels=factory/);
  assert.equal(call.auth, "Bearer test-token");

  const issues = (await api("/api/issues")).json.issues;
  const stranger = issues.find((issue) => issue.title === "Crash on empty input");
  const trusted = issues.find((issue) => issue.title === "Tidy the changelog");
  assert.equal(stranger.state, "proposed", "an issue from an unknown author waits for a human");
  assert.deepEqual(stranger.external, { type: "github", id: "7", url: "https://github.test/acme/widgets/issues/7", trusted: false });
  assert.match((await api(`/api/issues/${stranger.id}`)).json.body, /Imported from https:\/\/github\.test\/acme\/widgets\/issues\/7, opened by stranger/);

  // The trusted author's issue runs straight through and is reported.
  const landed = await waitForState(trusted.id, ["done"]);
  assert.equal(landed.merge.auto, true);
  const report = await waitFor("the comment", async () => github.comments.find((comment) => comment.number === "8"));
  assert.match(report.body, new RegExp(`landed a change for this issue as commit \`${landed.commit.slice(0, 12)}\``));

  // An untrusted author's issue never merges without a human.
  await act(stranger.id, "accept");
  const held = await waitForState(stranger.id, ["review"]);
  assert.match(held.merge.reasons.join(";"), /github issue by stranger, who is not in the connector's trusted_authors/);
  await act(stranger.id, "reject", { text: "Cannot reproduce." });
  const declined = await waitFor("the second comment", async () => github.comments.find((comment) => comment.number === "7"));
  assert.match(declined.body, /not working on this issue[\s\S]*Cannot reproduce/);

  const again = await runImport();
  assert.deepEqual([again.found, again.filed], [2, 0], "an issue is filed once");
  await sleep(600);
  assert.equal(github.comments.length, 2, "each outcome is reported once");
  const dispatches = app.store.dispatches();
  assert.ok(dispatches.every((entry) => !["import_issues", "report_issue"].includes(entry.def) || entry.kind === "system"), "connectors do not use the agent budget");
});

test("scheduled audits file proposals once and a human accepts or dismisses them", async () => {
  const runAudit = async (id) => {
    assert.equal((await api(`/api/schedules/${id}/run`, {})).status, 202);
    return waitFor(`audit ${id}`, async () => {
      const schedule = (await api("/api/schedules")).json.schedules.find((entry) => entry.id === id);
      return !schedule.running && schedule.last ? schedule.last : null;
    });
  };
  const head = cloneGit("rev-parse", "HEAD");
  const security = await runAudit("security");
  assert.equal(security.status, "succeeded");
  assert.equal(security.filed, 1);
  assert.equal((await runAudit("docs")).filed, 1);
  assert.equal(cloneGit("rev-parse", "HEAD"), head, "an audit changes nothing");

  const proposals = (await api("/api/issues")).json.issues.filter((issue) => issue.state === "proposed" && issue.source.startsWith("audit:"));
  assert.equal(proposals.length, 2);
  const finding = proposals.find((issue) => issue.source === "audit:security");
  assert.equal(finding.severity, "high");
  assert.match(finding.title, /Quote the branch name/);
  assert.equal((await runAudit("security")).filed, 0, "the same root cause is not filed twice");
  await act(finding.id, "dismiss", { text: "Accepted risk." });
  assert.equal((await runAudit("security")).filed, 0, "a dismissed finding stays dismissed");
  const other = proposals.find((issue) => issue.source === "audit:docs");
  await act(other.id, "accept");
  await waitForState(other.id, ["done"]);
});

test("a file dropped into the inbox folder becomes an issue", async () => {
  writeFileSync(join(app.store.dir, "inbox", "idea.md"), "# Dropped in by a script\n\nDEMO_DECLINE so it stops at triage.\n");
  const found = await waitFor("the dropped issue", async () =>
    (await api("/api/issues")).json.issues.find((issue) => issue.title === "Dropped in by a script"));
  assert.equal(found.source, "file");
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

  const later = await waitForState(second, ["done"]);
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
