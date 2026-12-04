import assert from "node:assert/strict";
import { test } from "node:test";

import { act } from "./actions.mjs";
import { settleTriage, triageTasks } from "./intake.mjs";
import { REQUESTS_HEADING, UNFINISHED, builderFeedback, requestsText, withRequests } from "./requests.mjs";
import { agentPlan, stageCall } from "./stages.mjs";
import { updateInPlace } from "../core/recipe.mjs";

// Just enough of the factory for the actions, triage and the stage calls.
function fakeFactory(current) {
  let minute = 0;
  const factory = {
    check: "npm test",
    policy: { risk_threshold: 3 },
    store: {
      getIssue: (id) => (id === current.id ? current : null),
      // Messages get the same made-up minutes as say gives them.
      update(ref, recipe, options) {
        const target = typeof ref === "string" ? this.getIssue(ref) : ref;
        const before = target.thread.length;
        updateInPlace((id) => this.getIssue(id), target, recipe, options);
        for (const entry of target.thread.slice(before)) {
          minute += 1;
          entry.at = `2026-11-25T10:0${minute}:00.000Z`;
        }
        return target;
      },
      say(target, by, kind, text) {
        minute += 1;
        target.thread.push({ at: `2026-11-25T10:0${minute}:00.000Z`, by, kind, text });
      },
      transition(target, to) {
        target.state = to;
      },
      state: { active: [] },
    },
    planGate: () => "plan_review",
    dependency: () => "",
    triageTasks: (result) => triageTasks(factory, result),
    forAgent: (text) => text,
    handoff: () => "/handoff/I-1.patch",
    referencedIssues: () => "",
    builderFeedback: (issue) => builderFeedback(factory, issue),
    withRequests: (issue, text) => withRequests(factory, issue, text),
  };
  return factory;
}

function planned() {
  return { id: "I-1", title: "t", type: "change", state: "plan_review", plan: "### Goal\nDo it.", body: "", feedback: "", thread: [], history: [], runs: [], patch: { id: "p1", base_sha: "abc", check: "passed" } };
}

async function twoRequests() {
  const issue = planned();
  const factory = fakeFactory(issue);
  await act(factory, issue.id, "approve_plan");
  issue.state = "review";
  await act(factory, issue.id, "request_changes", { text: "Keep the old name." });
  issue.feedback = ""; // a build settles in between
  issue.state = "review";
  await act(factory, issue.id, "request_changes", { text: "Add a test." });
  return { issue, factory };
}

test("two successive requests both reach the builder's feedback, oldest first, with dates", async () => {
  const { issue, factory } = await twoRequests();
  const { feedback, prior_patch: prior } = (await stageCall(factory, "build", issue))[1];
  assert.equal(feedback, [
    `${REQUESTS_HEADING}:`,
    "",
    "1. Requested 2026-11-25 10:01 UTC:",
    "   Keep the old name.",
    "",
    "2. Requested 2026-11-25 10:02 UTC:",
    "   Add a test.",
  ].join("\n"));
  assert.equal(prior, "/handoff/I-1.patch", "the previous attempt is still the starting point");
});

test("a reviewer's notes follow the list", async () => {
  const { issue, factory } = await twoRequests();
  issue.feedback = "The test is missing.";
  const feedback = builderFeedback(factory, issue);
  assert.ok(feedback.startsWith(`${REQUESTS_HEADING}:`));
  assert.ok(feedback.endsWith("Notes on the last attempt:\nThe test is missing."));
});

test("approving the plan starts a fresh list", async () => {
  const { issue, factory } = await twoRequests();
  issue.state = "plan_review";
  await act(factory, issue.id, "approve_plan");
  issue.feedback = "";
  assert.equal(builderFeedback(factory, issue), "");
  issue.state = "review";
  await act(factory, issue.id, "request_changes", { text: "Only this one." });
  assert.doesNotMatch(builderFeedback(factory, issue), /Keep the old name|Add a test/);
  assert.match(builderFeedback(factory, issue), /1\. Requested .*\n {3}Only this one\./);
});

test("a new triage starts a fresh list", async () => {
  const { issue, factory } = await twoRequests();
  await settleTriage(factory, issue, { status: "planned", reason: "", question: "", form: "", tasks: [{ kind: "chore", risk: 5, summary: "s", title: "t", plan: "### Goal\nAgain." }] });
  assert.equal(requestsText(factory, issue), "");
});

test("an issue from before the list passes its feedback on as it is", async () => {
  const issue = { ...planned(), state: "ready", feedback: "Rename it." };
  const factory = fakeFactory(issue);
  assert.equal((await stageCall(factory, "build", issue))[1].feedback, "Rename it.");
  issue.state = "review";
  await act(factory, issue.id, "request_changes", { text: "Also add a test." });
  assert.equal(issue.requests_from, 0);
  assert.match(builderFeedback(factory, issue), /1\. Requested .*\n {3}Also add a test\./);
});

test("the agent review and Integrate's recover get the list after the plan", async () => {
  const { issue, factory } = await twoRequests();
  for (const plan of [(await stageCall(factory, "review", issue))[1].plan, agentPlan(factory, issue, "integrate")]) {
    assert.ok(plan.startsWith("### Goal\nDo it.\n\n## Change requests so far"));
    assert.match(plan, /Keep the old name\.[\s\S]*Add a test\./);
  }
});

test("a long list clips older requests to their first lines and keeps the newest whole", async () => {
  const issue = planned();
  const factory = fakeFactory(issue);
  await act(factory, issue.id, "approve_plan");
  const long = (name) => Array.from({ length: 40 }, (_, line) => `${name} line ${line + 1} ${"x".repeat(60)}`).join("\n");
  for (const name of ["first", "second", "third"]) {
    issue.state = "review";
    await act(factory, issue.id, "request_changes", { text: long(name) });
  }
  const text = requestsText(factory, issue, 4000);
  assert.ok(text.length <= 4000);
  assert.match(text, /first line 3 x+\n {3}\(clipped: 37 more lines in the issue's thread\)/);
  assert.doesNotMatch(text, /first line 4 /);
  assert.ok(text.includes(long("third").split("\n").join("\n   ")), "the newest request is whole");

  const tight = requestsText(factory, issue, 3700);
  assert.match(tight, /^Change requests so far .*:\n\n\(1 earlier request left out for length; the issue's thread has them\)\n\n2\. Requested/);
  assert.ok(tight.includes("third line 40"));
});

test("a patch left by a build stopped for time is the previous attempt, with a note that it is unfinished", async () => {
  const issue = { ...planned(), state: "ready", feedback: "", patch: { stage: "partial", id: "p1" } };
  const factory = fakeFactory(issue);
  const { feedback, prior_patch: prior } = (await stageCall(factory, "build", issue))[1];
  assert.equal(prior, "/handoff/I-1.patch");
  assert.equal(feedback, UNFINISHED);
  assert.match(feedback, /stopped at its time budget and is unfinished/);
  assert.match(feedback, /"dropped"/, "it does not claim the work is there when the replay was dropped");
  issue.type = "flows";
  assert.equal((await stageCall(factory, "build", issue))[1].prior_patch, "/handoff/I-1.patch", "a rewire continues too");
});

test("without a stored partial patch, or on a build from a clean base, there is no previous attempt", async () => {
  const issue = { ...planned(), state: "ready", feedback: "", patch: { stage: "built", id: "p1" } };
  const factory = fakeFactory(issue);
  assert.equal((await stageCall(factory, "build", issue))[1].prior_patch, "");
  assert.equal((await stageCall(factory, "build", issue))[1].feedback, "");
  issue.patch.stage = "partial";
  issue.fresh = true;
  assert.equal((await stageCall(factory, "build", issue))[1].prior_patch, "");
  assert.equal((await stageCall(factory, "build", issue))[1].feedback, "");
});

test("a requested-changes round after a partial patch keeps both texts, and a built patch replaces the note", async () => {
  const issue = { ...planned(), patch: { stage: "partial", id: "p1" } };
  const factory = fakeFactory(issue);
  await act(factory, issue.id, "approve_plan");
  issue.state = "review";
  await act(factory, issue.id, "request_changes", { text: "Add a test." });
  const feedback = builderFeedback(factory, issue);
  assert.match(feedback, /Add a test\./);
  assert.ok(feedback.endsWith(UNFINISHED));
  issue.patch.stage = "built";
  assert.doesNotMatch(builderFeedback(factory, issue), /unfinished/);
});
