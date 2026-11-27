import assert from "node:assert/strict";
import { test } from "node:test";

import { settleTriage, splitIssue, triageTasks, waitingFor } from "./intake.mjs";
import { builderFeedback, withRequests } from "./requests.mjs";
import { stageCall } from "./stages.mjs";

const plan = "### Goal\nDo it.";

test("triage tasks keep a valid tier and effort and drop unknown ones", () => {
  const tasks = triageTasks(null, { tasks: JSON.stringify([
    { title: "a", plan, tier: "deep", effort: "high" },
    { title: "b", plan, tier: "huge", effort: "extreme" },
    { title: "c", plan },
    { title: "d", plan, model: "sonnet" },
  ]) });
  assert.deepEqual(tasks.map((task) => [task.tier, task.effort]), [["deep", "high"], ["", ""], ["", ""], ["quick", ""]]);
});

test("a result with no task list takes tier and effort from its own fields", () => {
  const [task] = triageTasks(null, { title: "a", plan, tier: "quick", effort: "low" });
  assert.deepEqual([task.tier, task.effort], ["quick", "low"]);
});

const factory = {
  check: "npm test",
  forAgent: (text) => text,
  handoff: () => "",
  referencedIssues: () => "",
  builderFeedback: (issue) => builderFeedback(factory, issue),
  withRequests: (issue, text) => withRequests(factory, issue, text),
};

test("build gets the tier by risk and triage's effort; the review gets the build's tier", () => {
  const issue = { id: "I-1", title: "t", plan, body: "", feedback: "", type: "change", tier: "quick", effort: "low", risk: 8, patch: { base_sha: "abc" } };
  // deep_from_risk is 7 when the workflows' agents.jh does not say.
  assert.deepEqual([stageCall(factory, "build", issue)[1].tier, stageCall(factory, "build", issue)[1].effort], ["deep", "low"]);
  assert.equal(stageCall(factory, "build", { ...issue, risk: 2 })[1].tier, "quick");
  const [def, args] = stageCall(factory, "review", issue);
  assert.equal(def, "review");
  assert.deepEqual([args.tier, args.effort], ["deep", "low"]);
});

test("an issue created before tier and effort existed builds deep with no effort", () => {
  const issue = { id: "I-1", title: "t", plan, body: "", feedback: "", type: "change", patch: { base_sha: "abc" } };
  assert.deepEqual([stageCall(factory, "build", issue)[1].tier, stageCall(factory, "build", issue)[1].effort, stageCall(factory, "review", issue)[1].effort], ["deep", "", ""]);
});

// Just enough of the factory for settleTriage: it records what was said and
// where the issue went.
function triageFactory() {
  const said = [];
  const logged = [];
  const fake = {
    policy: { risk_threshold: 3 },
    log: (message) => logged.push(message),
    planGate: () => "plan_review",
    dependency: () => "",
    triageTasks: (result) => triageTasks(fake, result),
    store: {
      say: (issue, by, kind, text) => said.push({ by, kind, text }),
      transition: (issue, to) => { issue.state = to; },
      getIssue: () => null,
    },
  };
  return { fake, said, logged };
}
const asking = (form) => ({ decision: "ask", kind: "feature", risk: "5", summary: "s", question: "Which database?", form });

test("a question with a valid form keeps the form on the issue", () => {
  const { fake, logged } = triageFactory();
  const issue = { id: "I-1", state: "triaging", form: null };
  settleTriage(fake, issue, asking(JSON.stringify([{ id: "db", label: "Which database?", type: "radio", options: ["Postgres", "SQLite"] }])));
  assert.equal(issue.state, "needs_info");
  assert.equal(issue.question, "Which database?");
  assert.deepEqual(issue.form.map((field) => [field.id, field.type, field.options]), [["db", "radio", ["Postgres", "SQLite"]]]);
  assert.deepEqual(logged, []);
});

test("a bad or missing form leaves the plain question, with no error", () => {
  for (const form of ["[{\"id\":\"db\",\"label\":\"<b>x</b>\",\"type\":\"radio\"}]", "{not json", undefined, ""]) {
    const { fake, said, logged } = triageFactory();
    const issue = { id: "I-1", state: "triaging", form: [{ id: "old" }] };
    settleTriage(fake, issue, asking(form));
    assert.equal(issue.state, "needs_info");
    assert.equal(issue.form, null, "an earlier form does not linger either");
    assert.deepEqual(said.map((entry) => entry.text), ["Which database?"]);
    assert.equal(logged.length, form ? 1 : 0);
  }
});

test("a plan clears the question and its form", () => {
  const { fake } = triageFactory();
  const issue = { id: "I-1", state: "triaging", question: "Which database?", form: [{ id: "db" }] };
  settleTriage(fake, issue, { decision: "plan", kind: "feature", risk: "5", summary: "s", title: "t", plan, question: "", form: "", tasks: "" });
  assert.equal(issue.state, "plan_review");
  assert.deepEqual([issue.question, issue.form], ["", null]);
});

const planned = (extra) => ({ decision: "plan", kind: "feature", risk: "5", summary: "s", title: "t", plan, question: "", form: "", tasks: "", ...extra });

test("triage sets the priority it gives, and the plan shows the change", () => {
  const { fake } = triageFactory();
  const issue = { id: "I-1", state: "triaging", priority: "medium" };
  settleTriage(fake, issue, planned({ priority: "High" }));
  assert.equal(issue.priority, "high");
  assert.match(issue.plan, /\nPriority: high \(was medium\)\.$/);
});

test("triage records each field it changes, and skips an unchanged one", () => {
  const { fake } = triageFactory();
  fake.dependency = (id) => id;
  const issue = { id: "I-1", state: "triaging", history: [], priority: "medium", risk: "", tier: "", effort: "", after: "" };
  settleTriage(fake, issue, planned({ priority: "low", risk: "8", tier: "deep", effort: "high", after: "I-9" }));
  const changes = Object.fromEntries(issue.history.filter((entry) => entry.field).map((entry) => [entry.field, entry]));
  assert.deepEqual(["priority", "tier", "effort", "risk", "after"].map((field) => [field, changes[field].from, changes[field].to, changes[field].by]), [
    ["priority", "medium", "low", "triage"],
    ["tier", "", "deep", "triage"],
    ["effort", "", "high", "triage"],
    ["risk", "", "8", "triage"],
    ["after", "", "I-9", "triage"],
  ]);
  assert.equal(issue.history.filter((entry) => entry.field).length, 5);
});

test("triage adds no history entry for a field it leaves as it is", () => {
  const { fake } = triageFactory();
  fake.dependency = () => "I-9";
  const issue = { id: "I-1", state: "triaging", history: [], priority: "low", risk: 5, tier: "quick", effort: "low", after: "I-9" };
  settleTriage(fake, issue, planned({ priority: "low", risk: "5", tier: "quick", effort: "low", after: "I-9" }));
  assert.deepEqual(issue.history.filter((entry) => entry.field), []);
});

test("triage does not copy the suggested risk into the issue's risk", () => {
  const { fake } = triageFactory();
  const issue = { id: "I-1", state: "triaging", priority: "medium", suggested_risk: 1, body: "", title: "t" };
  settleTriage(fake, issue, planned({ risk: "8" }));
  assert.equal(issue.risk, 8);
  assert.equal(issue.suggested_risk, 1);
});

test("a priority chosen with the new issue is kept when triage gives none or an unknown one", () => {
  for (const priority of [undefined, "", "urgent"]) {
    const { fake } = triageFactory();
    const issue = { id: "I-1", state: "triaging", priority: "low" };
    settleTriage(fake, issue, planned({ priority }));
    assert.equal(issue.priority, "low");
    assert.equal(issue.plan, plan, "nothing changed, so the plan says nothing");
  }
});

test("each task of a split takes its own priority, or the request's", () => {
  const { fake } = triageFactory();
  const created = [];
  const states = [];
  fake.store.createIssue = (fields) => {
    const made = { ...fields, id: `I-${created.length + 2}`, thread: [] };
    created.push(made);
    states.push(fields.state);
    return made;
  };
  fake.store.saveIssue = () => {};
  fake.splitIssue = (target, tasks) => splitIssue(fake, target, tasks);
  const issue = { id: "I-1", state: "triaging", priority: "low", body: "", title: "t" };
  settleTriage(fake, issue, planned({ tasks: JSON.stringify([{ title: "a", plan, priority: "high" }, { title: "b", plan }]) }));
  assert.deepEqual(created.map((task) => task.priority), ["high", "low"]);
  assert.deepEqual(states, ["queued", "queued"], "a split-off issue is created waiting for triage");
  assert.equal(issue.state, "split");
});

test("a submitted patch is planned as one issue: never split, never folded in", () => {
  const { fake } = triageFactory();
  fake.splitIssue = () => assert.fail("a patch is never split");
  const issue = { id: "I-1", type: "patch", state: "triaging", priority: "medium", body: "", title: "t" };
  settleTriage(fake, issue, planned({ tasks: JSON.stringify([{ title: "a", plan, existing: "I-7" }, { title: "b", plan }]) }));
  assert.deepEqual([issue.state, issue.title], ["plan_review", "a"]);
});

test("past the plan gate a submitted patch skips the build; above it, it waits for you", () => {
  for (const [gate, state] of [["ready", "built"], ["plan_review", "plan_review"]]) {
    const { fake } = triageFactory();
    fake.planGate = () => gate;
    const issue = { id: "I-1", type: "patch", state: "triaging" };
    settleTriage(fake, issue, planned({}));
    assert.equal(issue.state, state);
  }
  const { fake } = triageFactory();
  fake.planGate = () => "ready";
  const change = { id: "I-2", type: "change", state: "triaging" };
  settleTriage(fake, change, planned({}));
  assert.equal(change.state, "ready");
});

test("triage never folds a request into a submitted patch", () => {
  const { fake } = triageFactory();
  const target = { id: "I-7", type: "patch", state: "plan_review", title: "A patch", body: "diff" };
  fake.store.getIssue = (id) => (id === "I-7" ? target : null);
  let split = null;
  fake.splitIssue = (issue, tasks) => { split = tasks; };
  const issue = { id: "I-1", type: "change", state: "triaging" };
  settleTriage(fake, issue, planned({ tasks: JSON.stringify([{ title: "a", plan, existing: "I-7" }]) }));
  assert.equal(split, null);
  assert.equal(issue.state, "plan_review", "it is planned as an issue of its own");
  assert.equal(target.body, "diff");
});

test("an approved submitted patch whose dependency closed waits for you to retry, saying so", () => {
  const { fake } = triageFactory();
  fake.store.getIssue = (id) => (id === "I-7" ? { id: "I-7", state: "rejected" } : null);
  fake.store.saveIssue = () => {};
  fake.needsAttention = (target, from, message) => Object.assign(target, { state: "attention", failed_from: from, error: message, after_closed: "" });
  const issue = { id: "I-1", type: "patch", state: "approved", after: "I-7", history: [] };
  assert.equal(waitingFor(fake, issue), null);
  assert.deepEqual([issue.state, issue.failed_from, issue.after, issue.after_closed], ["attention", "approved", "", "I-7"]);
  const change = issue.history.find((entry) => entry.field === "after");
  assert.deepEqual([change.from, change.to, change.by], ["I-7", "", "waitingFor"]);
  assert.match(issue.error, /to be integrated after I-7, which is rejected\. Retry to integrate it anyway/);
});

test("an issue holding the patch its build asked about cannot take another request", () => {
  const { fake } = triageFactory();
  const target = { id: "I-7", type: "change", state: "needs_info", patch: { stage: "built" }, delegated: null, title: "Guessed", body: "b", thread: [] };
  fake.store.getIssue = (id) => (id === "I-7" ? target : null);
  fake.store.saveIssue = () => {};
  const issue = { id: "I-1", state: "triaging", priority: "medium", body: "", title: "t" };
  settleTriage(fake, issue, planned({ tasks: JSON.stringify([{ title: "a", plan, existing: "I-7" }]) }));
  assert.equal(target.state, "needs_info", "its plan is not rewritten, so its patch is not dropped");
  assert.equal(issue.state, "plan_review", "the request becomes its own issue");
  assert.deepEqual([issue.title, issue.plan], ["a", plan]);
  // Waiting for an answer with no patch, it could take it.
  const { fake: other } = triageFactory();
  const open = { ...target, patch: null };
  other.store.getIssue = (id) => (id === "I-7" ? open : null);
  other.store.saveIssue = () => {};
  other.splitIssue = (from, tasks) => splitIssue(other, from, tasks);
  settleTriage(other, { id: "I-2", state: "triaging", priority: "medium", body: "", title: "t2" }, planned({ tasks: JSON.stringify([{ title: "a", plan, existing: "I-7" }]) }));
  assert.equal(open.state, "plan_review");
});
