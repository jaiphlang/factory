// How work arrives: the GitHub import example and the API it files through,
// scheduled audits, the drop folder, and what triage does with a request.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { start } from "../server/main.mjs";
import { detectCheck } from "../server/workspace/index.mjs";
import {
  act, api, app, base, cloneGit, newIssue, save, useFactory, waitFor, waitForState,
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

test("outside issues come through the API: the trusted one runs straight through, the untrusted one waits for a human, and each outcome is reported once", async () => {
  const outside = (id, author, trusted) => ({ type: "github", id, url: `https://github.test/acme/widgets/issues/${id}`, trusted, project: "acme/widgets", author, reported: "" });
  const filed = async (title, external) => (await api("/api/issues", { title, body: "Steps: run with no arguments.", external })).json;
  const stranger = await filed("Crash on empty input", outside("7", "stranger", false));
  const trusted = await filed("Tidy the changelog", outside("8", "maintainer", true));
  const listed = (await api("/api/issues?external=github")).json.issues;
  assert.deepEqual(listed.find((issue) => issue.id === stranger.id).external, outside("7", "stranger", false));
  assert.equal(listed.find((issue) => issue.id === trusted.id).external.trusted, true);
  assert.equal((await api(`/api/issues/${stranger.id}`)).json.source, "github");
  for (const issue of [stranger, trusted]) {
    assert.equal((await api(`/api/issues/${issue.id}`)).json.history[0].to, "queued", "every outside issue starts waiting for triage");
  }

  const landed = await waitForState(trusted.id, ["done"]);
  assert.equal(landed.merge.auto, true);
  const unreported = (await api("/api/issues?external=github&unreported=1")).json.issues;
  assert.deepEqual(unreported.map((issue) => issue.id), [trusted.id]);
  assert.match(unreported[0].outcome, new RegExp(`landed a change for this issue as commit \`${landed.commit.slice(0, 12)}\``));
  assert.equal((await api(`/api/issues/${trusted.id}/reported`, { state: "done" })).status, 200);
  assert.equal((await api(`/api/issues/${trusted.id}`)).json.external.reported, "done");

  const held = await waitForState(stranger.id, ["review"]);
  assert.match(held.merge.reasons.join(";"), /github issue by stranger, whom the import did not mark trusted/);
  await act(stranger.id, "reject", { text: "Cannot reproduce." });
  const declined = (await api("/api/issues?external=github&unreported=1")).json.issues;
  assert.deepEqual(declined.map((issue) => issue.id), [stranger.id]);
  assert.match(declined[0].outcome, /not working on this issue/);
  assert.doesNotMatch(declined[0].outcome, /Cannot reproduce/, "an untrusted author gets the fixed sentence only, never the reject note");
  await api(`/api/issues/${stranger.id}/reported`, { state: "rejected" });
  assert.deepEqual((await api("/api/issues?external=github&unreported=1")).json.issues, []);
});

test("an import schedule runs its def on the host worker, records the answer's summary, and uses no agent budget", async () => {
  for (const [def, project] of [["import_github_issues", "acme/widgets"], ["import_gitlab_issues", "acme/widgets"]]) {
    const id = def.replace(/_/g, "-");
    await saved("/api/schedules", { id, title: `Run ${def}`, cron: "*/15 * * * *", def, worker: "host", args: { project, label: "factory", trusted_authors: "maintainer", write_back: "yes" }, enabled: false });
    assert.equal((await api(`/api/schedules/${id}/run`, {})).status, 202);
    const last = await waitFor(`${def} to finish`, async () => {
      const entry = (await api("/api/schedules")).json.schedules.find((item) => item.id === id);
      return !entry.running && entry.last ? entry.last : null;
    });
    assert.deepEqual([last.status, last.summary], ["succeeded", `Stub ${def.split("_")[1]} import: no request sent.`]);
    const dispatches = app.store.dispatches().filter((entry) => entry.def === def);
    assert.ok(dispatches.length >= 1 && dispatches.every((entry) => entry.kind === "system"), "the import calls no agent and does not use the agent budget");
    await saved(`/api/schedules/${id}/delete`, {});
  }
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
  const target = await newIssue("Add a retry flag", "DEMO_LOW_SAFETY");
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
