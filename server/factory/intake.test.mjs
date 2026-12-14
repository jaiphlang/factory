import assert from "node:assert/strict";
import { test } from "node:test";

import { waitingFor } from "./after-links.mjs";
import { mergeDecision } from "./gates.mjs";
import { createFlowEdit, settleTriage, splitIssue, triageTasks } from "./intake.mjs";
import { builderFeedback, withRequests } from "./requests.mjs";
import { inheritReferenceMarks, stageCall, triageContext } from "./stages.mjs";
import { updateInPlace } from "../core/recipe.mjs";

const plan = "### Goal\nDo it.";

// One task of triage's answer (flows/triage.jh's returns schema).
const task = (extra = {}) => ({ title: "t", kind: "feature", safety: 6, tier: "deep", effort: "high", priority: "", summary: "s", plan, existing: "", after: "", child: "", workflow: false, ...extra });

test("triage tasks keep a valid tier and effort and drop unknown ones", () => {
  const tasks = triageTasks(null, { status: "split", tasks: [
    task({ title: "a", tier: "deep", effort: "high" }),
    task({ title: "b", tier: "huge", effort: "extreme" }),
    task({ title: "c", tier: undefined, effort: undefined }),
  ] });
  assert.deepEqual(tasks.map((item) => [item.tier, item.effort]), [["deep", "high"], ["", ""], ["", ""]]);
});

test("a planned or split result without tasks fails the run", () => {
  assert.throws(() => triageTasks(null, { status: "planned", tasks: [] }), /triage answered planned with no tasks/);
  assert.throws(() => triageTasks(null, { status: "split", tasks: "[]" }), /triage answered split with no tasks/);
});

const factory = {
  check: "npm test",
  forAgent: (text) => text,
  handoff: () => "",
  referencedIssues: () => "",
  builderFeedback: (issue) => builderFeedback(factory, issue),
  withRequests: (issue, text) => withRequests(factory, issue, text),
};

test("build gets the tier by safety and triage's effort; the review gets the build's tier", async () => {
  const issue = { id: "I-1", title: "t", plan, body: "", feedback: "", type: "change", tier: "quick", effort: "low", safety: 3, patch: { base_sha: "abc" } };
  // deep_up_to_safety is 4 when the workflows' agents.jh does not say.
  assert.deepEqual([(await stageCall(factory, "build", issue))[1].tier, (await stageCall(factory, "build", issue))[1].effort], ["deep", "low"]);
  assert.equal((await stageCall(factory, "build", { ...issue, safety: 9 }))[1].tier, "quick");
  const [def, args] = await stageCall(factory, "review", issue);
  assert.equal(def, "review");
  assert.deepEqual([args.tier, args.effort], ["deep", "low"]);
});

test("an issue created before tier and effort existed builds deep with no effort", async () => {
  const issue = { id: "I-1", title: "t", plan, body: "", feedback: "", type: "change", patch: { base_sha: "abc" } };
  assert.deepEqual([(await stageCall(factory, "build", issue))[1].tier, (await stageCall(factory, "build", issue))[1].effort, (await stageCall(factory, "review", issue))[1].effort], ["deep", "", ""]);
});

// Just enough of the factory for settleTriage: it records what was said and
// where the issue went.
function triageFactory() {
  const said = [];
  const logged = [];
  const fake = {
    policy: { min_safety: 8 },
    log: (message) => logged.push(message),
    planGate: () => "plan_review",
    dependency: () => "",
    triageTasks: (result) => triageTasks(fake, result),
    store: {
      say: (issue, by, kind, text) => said.push({ by, kind, text }),
      transition: (issue, to) => { issue.state = to; },
      getIssue: () => null,
      update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
      draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
    },
  };
  fake.inheritReferenceMarks = (target) => inheritReferenceMarks(fake, target);
  return { fake, said, logged };
}
const planned = (extra) => ({ status: "planned", reason: "", question: "", form: "", tasks: [task(extra)] });
const split = (tasks) => ({ status: "split", reason: "Cut by area.", question: "", form: "", tasks: tasks.map(task) });
const asking = (form) => ({ status: "needs_info", reason: "s", question: "Which database?", form, tasks: [] });

test("a question with a valid form keeps the form on the issue", async () => {
  const { fake, logged } = triageFactory();
  const issue = { id: "I-1", state: "triaging", form: null };
  await settleTriage(fake, issue, asking(JSON.stringify([{ id: "db", label: "Which database?", type: "radio", options: ["Postgres", "SQLite"] }])));
  assert.equal(issue.state, "needs_info");
  assert.equal(issue.question, "Which database?");
  assert.deepEqual(issue.form.map((field) => [field.id, field.type, field.options]), [["db", "radio", ["Postgres", "SQLite"]]]);
  assert.deepEqual(logged, []);
});

test("a bad or missing form leaves the plain question, with no error", async () => {
  for (const form of ["[{\"id\":\"db\",\"label\":\"<b>x</b>\",\"type\":\"radio\"}]", "{not json", undefined, ""]) {
    const { fake, said, logged } = triageFactory();
    const issue = { id: "I-1", state: "triaging", form: [{ id: "old" }] };
    await settleTriage(fake, issue, asking(form));
    assert.equal(issue.state, "needs_info");
    assert.equal(issue.form, null, "an earlier form does not linger either");
    assert.deepEqual(said.map((entry) => entry.text), ["Which database?"]);
    assert.equal(logged.length, form ? 1 : 0);
  }
});

test("a plan clears the question and its form", async () => {
  const { fake } = triageFactory();
  const issue = { id: "I-1", state: "triaging", question: "Which database?", form: [{ id: "db" }] };
  await settleTriage(fake, issue, planned({}));
  assert.equal(issue.state, "plan_review");
  assert.deepEqual([issue.question, issue.form], ["", null]);
});



test("triage sets the priority it gives, and the plan shows the change", async () => {
  const { fake } = triageFactory();
  const issue = { id: "I-1", state: "triaging", priority: "medium" };
  await settleTriage(fake, issue, planned({ priority: "high" }));
  assert.equal(issue.priority, "high");
  assert.match(issue.plan, /\nPriority: high \(was medium\)\.$/);
});

test("triage records each field it changes, and skips an unchanged one", async () => {
  const { fake } = triageFactory();
  fake.dependency = (id) => id;
  const issue = { id: "I-1", state: "triaging", history: [], priority: "medium", safety: "", tier: "", effort: "", after: "" };
  await settleTriage(fake, issue, planned({ priority: "low", safety: 3, tier: "deep", effort: "high", after: "I-9" }));
  const changes = Object.fromEntries(issue.history.filter((entry) => entry.field).map((entry) => [entry.field, entry]));
  assert.deepEqual(["priority", "tier", "effort", "safety", "after"].map((field) => [field, changes[field].from, changes[field].to, changes[field].by]), [
    ["priority", "medium", "low", "triage"],
    ["tier", "", "deep", "triage"],
    ["effort", "", "high", "triage"],
    ["safety", "", "3", "triage"],
    ["after", "", "I-9", "triage"],
  ]);
  assert.equal(issue.history.filter((entry) => entry.field).length, 5);
});

test("triage adds no history entry for a field it leaves as it is", async () => {
  const { fake } = triageFactory();
  fake.dependency = () => "I-9";
  const issue = { id: "I-1", state: "triaging", history: [], priority: "low", safety: 6, tier: "quick", effort: "low", after: "I-9" };
  await settleTriage(fake, issue, planned({ priority: "low", safety: 6, tier: "quick", effort: "low", after: "I-9" }));
  assert.deepEqual(issue.history.filter((entry) => entry.field), []);
});

test("triage does not copy the suggested safety into the issue's safety", async () => {
  const { fake } = triageFactory();
  const issue = { id: "I-1", state: "triaging", priority: "medium", suggested_safety: 10, body: "", title: "t" };
  await settleTriage(fake, issue, planned({ safety: 3 }));
  assert.equal(issue.safety, 3);
  assert.equal(issue.suggested_safety, 10);
});

test("a workflow from before safety still answers risk; it is read as 11 minus it", async () => {
  const { fake } = triageFactory();
  const issue = { id: "I-1", state: "triaging", priority: "medium", body: "", title: "t" };
  await settleTriage(fake, issue, planned({ safety: undefined, risk: 2 }));
  assert.equal(issue.safety, 9);
  assert.equal("risk" in issue, false);
});

test("a priority chosen with the new issue is kept when triage gives none or an unknown one", async () => {
  for (const priority of ["", "urgent"]) {
    const { fake } = triageFactory();
    const issue = { id: "I-1", state: "triaging", priority: "low" };
    await settleTriage(fake, issue, planned({ priority }));
    assert.equal(issue.priority, "low");
    assert.equal(issue.plan, plan, "nothing changed, so the plan says nothing");
  }
});

test("each task of a split takes its own priority, or the request's", async () => {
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
  await settleTriage(fake, issue, split([{ title: "a", priority: "high" }, { title: "b" }]));
  assert.deepEqual(created.map((task) => task.priority), ["high", "low"]);
  assert.deepEqual(states, ["queued", "queued"], "a split-off issue is created waiting for triage");
  assert.equal(issue.state, "split");
});

test("a submitted patch is planned as one issue: never split, never folded in", async () => {
  const { fake } = triageFactory();
  fake.splitIssue = () => assert.fail("a patch is never split");
  const issue = { id: "I-1", type: "patch", state: "triaging", priority: "medium", body: "", title: "t" };
  await settleTriage(fake, issue, split([{ title: "a", existing: "I-7" }, { title: "b" }]));
  assert.deepEqual([issue.state, issue.title], ["plan_review", "a"]);
});

const AUTO = { policy: { min_safety: 8, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: [] } };
const decided = (issue) => mergeDecision(AUTO, { ...issue, safety: 10, external: null, source: "human", review: { status: "approve" }, patch: { check: "passed" } }, { lines: 4, paths: ["src/a.js"] });
const named = (id, fields) => ({ id, title: `Title of ${id}`, state: "queued", body: "outside text", plan: "", feedback: "", thread: [], external: null, untrusted: "", audited: "", source: "human", ...fields });
const patchIssue = () => ({
  id: "I-0100", type: "patch", state: "triaging", title: "Submitted", body: "The patch.", feedback: "", plan: "", thread: [],
  priority: "medium", untrusted: "", audited: "", external: null, source: "human", history: [],
});

test("a submitted patch that skips build inherits marks from an id only in its final plan", async () => {
  const origins = [
    [named("I-0901", { external: { type: "github", trusted: false } }), "untrusted"],
    [named("I-0902", { source: "audit:security_audit" }), "audited"],
  ];
  for (const [origin, field] of origins) {
    const { fake } = triageFactory();
    fake.planGate = () => "ready";
    fake.store.getIssue = (id) => (id === origin.id ? origin : null);
    const issue = patchIssue();
    assert.equal([issue.body, issue.feedback, issue.plan].join("\n").includes(origin.id), false);
    await settleTriage(fake, issue, planned({ plan: `### Goal\nDo the work.\n\nSee ${origin.id}.`, safety: 10 }));
    assert.equal(issue.state, "built");
    assert.equal(issue[field], origin.id);
    assert.equal(issue[field === "untrusted" ? "audited" : "untrusted"], "");
    const decision = decided(issue);
    assert.equal(decision.auto, false);
    assert.match(decision.reasons.join("\n"), new RegExp(origin.id));
  }

  // The plan is not final in plan review, so a later edit can still drop the id.
  const { fake } = triageFactory();
  fake.planGate = () => "plan_review";
  fake.store.getIssue = (id) => (id === "I-0901" ? origins[0][0] : null);
  const waiting = patchIssue();
  await settleTriage(fake, waiting, planned({ plan: "### Goal\nSee I-0901.", safety: 3 }));
  assert.equal(waiting.state, "plan_review");
  assert.equal(waiting.untrusted, "");
  assert.equal(waiting.audited, "");

  const { fake: clean } = triageFactory();
  clean.planGate = () => "ready";
  const plain = patchIssue();
  await settleTriage(clean, plain, planned({ plan: "### Goal\nDo the work.", safety: 10 }));
  assert.equal(plain.state, "built");
  assert.equal(plain.untrusted, "");
  assert.equal(plain.audited, "");
  assert.deepEqual(decided(plain), { auto: true, reasons: [] });

  // Five harmless ids first: the sixth untrusted id is past the prompt's
  // five, but marks still inherit from every named id that exists.
  const { fake: sixth } = triageFactory();
  sixth.planGate = () => "ready";
  const harmless = ["I-0001", "I-0002", "I-0003", "I-0004", "I-0005"].map((id) => named(id));
  const late = named("I-0006", { external: { type: "github", trusted: false } });
  const byId = Object.fromEntries([...harmless, late].map((item) => [item.id, item]));
  sixth.store.getIssue = (id) => byId[id] ?? null;
  const lateMarked = patchIssue();
  await settleTriage(sixth, lateMarked, planned({
    plan: `### Goal\nDo the work.\n\nSee ${[...harmless, late].map((item) => item.id).join(" ")}.`,
    safety: 10,
  }));
  assert.equal(lateMarked.state, "built");
  assert.equal(lateMarked.untrusted, "I-0006");
  assert.equal(decided(lateMarked).auto, false);
});

test("past the plan gate a submitted patch skips the build; above it, it waits for you", async () => {
  for (const [gate, state] of [["ready", "built"], ["plan_review", "plan_review"]]) {
    const { fake } = triageFactory();
    fake.planGate = () => gate;
    const issue = { id: "I-1", type: "patch", state: "triaging" };
    await settleTriage(fake, issue, planned({}));
    assert.equal(issue.state, state);
  }
  const { fake } = triageFactory();
  fake.planGate = () => "ready";
  const change = { id: "I-2", type: "change", state: "triaging" };
  await settleTriage(fake, change, planned({}));
  assert.equal(change.state, "ready");
});

test("triage never folds a request into a submitted patch", async () => {
  const { fake } = triageFactory();
  const target = { id: "I-7", type: "patch", state: "plan_review", title: "A patch", body: "diff" };
  fake.store.getIssue = (id) => (id === "I-7" ? target : null);
  let parts = null;
  fake.splitIssue = (issue, tasks) => { parts = tasks; };
  const issue = { id: "I-1", type: "change", state: "triaging" };
  await settleTriage(fake, issue, split([{ title: "a", existing: "I-7" }]));
  assert.equal(parts, null);
  assert.equal(issue.state, "plan_review", "it is planned as an issue of its own");
  assert.equal(target.body, "diff");
});

test("an approved submitted patch whose dependency closed waits for you to retry, saying so", async () => {
  const { fake } = triageFactory();
  fake.store.getIssue = (id) => (id === "I-7" ? { id: "I-7", state: "rejected" } : null);
  fake.store.saveIssue = () => {};
  fake.needsAttention = (target, from, message) => Object.assign(target, { state: "attention", failed_from: from, error: message, after_closed: "" });
  const issue = { id: "I-1", type: "patch", state: "approved", after: "I-7", history: [] };
  assert.equal(await waitingFor(fake, issue), null);
  assert.deepEqual([issue.state, issue.failed_from, issue.after, issue.after_closed], ["attention", "approved", "", "I-7"]);
  const change = issue.history.find((entry) => entry.field === "after");
  assert.deepEqual([change.from, change.to, change.by], ["I-7", "", "waitingFor"]);
  assert.match(issue.error, /to be integrated after I-7, which is rejected\. Retry to integrate it anyway/);
});

test("an issue holding the patch its build asked about cannot take another request", async () => {
  const { fake } = triageFactory();
  const target = { id: "I-7", type: "change", state: "needs_info", patch: { stage: "built" }, delegated: null, title: "Guessed", body: "b", thread: [] };
  fake.store.getIssue = (id) => (id === "I-7" ? target : null);
  fake.store.saveIssue = () => {};
  const issue = { id: "I-1", state: "triaging", priority: "medium", body: "", title: "t" };
  await settleTriage(fake, issue, split([{ title: "a", existing: "I-7" }]));
  assert.equal(target.state, "needs_info", "its plan is not rewritten, so its patch is not dropped");
  assert.equal(issue.state, "plan_review", "the request becomes its own issue");
  assert.deepEqual([issue.title, issue.plan], ["a", plan]);
  // Waiting for an answer with no patch, it could take it.
  const { fake: other } = triageFactory();
  const open = { ...target, patch: null };
  other.store.getIssue = (id) => (id === "I-7" ? open : null);
  other.store.saveIssue = () => {};
  other.splitIssue = (from, tasks) => splitIssue(other, from, tasks);
  await settleTriage(other, { id: "I-2", state: "triaging", priority: "medium", body: "", title: "t2" }, split([{ title: "a", existing: "I-7" }]));
  assert.equal(open.state, "plan_review");
});

test("a planned answer with several tasks, or one folded in, is not a plan: the run fails", async () => {
  const { fake } = triageFactory();
  const issue = { id: "I-1", state: "triaging", priority: "medium" };
  await assert.rejects(async () => settleTriage(fake, issue, { ...split([{ title: "a" }, { title: "b" }]), status: "planned" }), /triage answered planned with 2 task\(s\); planned is one new task, split is the rest/);
  await assert.rejects(async () => settleTriage(fake, issue, { status: "plan" }), /The triage returned the status "plan"; it must be one of planned, split, needs_info, declined/);
  assert.equal(issue.state, "triaging");
});

test("a declined request keeps triage's reason", async () => {
  const { fake, said } = triageFactory();
  const issue = { id: "I-1", state: "triaging" };
  await settleTriage(fake, issue, { status: "declined", reason: "Out of scope.", question: "", form: "", tasks: [] });
  assert.equal(issue.state, "rejected");
  assert.equal(issue.summary, "Out of scope.");
  assert.deepEqual(said, [{ by: "agent", kind: "declined", text: "Out of scope." }]);
});

test("a workflow task becomes a workflow edit: rewire, safety 1, and its plan always waits for you", async () => {
  const { fake } = triageFactory();
  fake.planGate = () => "ready";
  const issue = { id: "I-1", type: "change", state: "triaging", body: "Make Ship deploy." };
  await settleTriage(fake, issue, planned({ workflow: true, safety: 9, child: "web" }));
  assert.deepEqual([issue.type, issue.safety, issue.state, issue.child], ["flows", 1, "plan_review", ""]);
  // Planned again without it, the issue builds as an ordinary change.
  issue.state = "triaging";
  await settleTriage(fake, issue, planned({}));
  assert.deepEqual([issue.type, issue.state], ["change", "ready"]);
});

test("only a literal true makes a workflow task, and a submitted patch is never one", async () => {
  assert.deepEqual(triageTasks(null, { status: "split", tasks: [task({ workflow: true }), task({ workflow: "true" }), task({ workflow: undefined })] }).map((item) => item.workflow), [true, false, false]);
  const { fake } = triageFactory();
  const issue = { id: "I-1", type: "patch", state: "triaging" };
  await settleTriage(fake, issue, planned({ workflow: true }));
  assert.equal(issue.type, "patch");
});

test("a split keeps workflow parts apart: their own issues, never folded in", async () => {
  const { fake } = triageFactory();
  const target = { id: "I-7", type: "change", state: "queued", title: "Open", body: "x", thread: [] };
  fake.store.getIssue = (id) => (id === "I-7" ? target : null);
  const created = [];
  fake.store.createIssue = (fields) => {
    const made = { ...fields, id: `I-${created.length + 2}`, thread: [] };
    created.push(made);
    return made;
  };
  fake.store.saveIssue = () => {};
  fake.splitIssue = (from, tasks) => splitIssue(fake, from, tasks);
  const issue = { id: "I-1", type: "change", state: "triaging", body: "Deploy on Ship, and fix the build output.", title: "t" };
  await settleTriage(fake, issue, split([{ title: "ship", workflow: true, existing: "I-7" }, { title: "app", after: "1" }]));
  assert.deepEqual(created.map((made) => [made.title, made.type, made.state]), [["ship", "flows", "plan_review"], ["app", "change", "plan_review"]]);
  assert.equal(target.body, "x", "a workflow part is not folded into another issue");
  assert.equal(created[1].after, created[0].id);
});

test("Edit with a prompt files a request for triage, which is told it asks for a workflow edit", async () => {
  let made = null;
  const factory = { store: { createIssue: (fields) => { made = fields; return fields; } } };
  await createFlowEdit(factory, "Make Ship deploy.\n![spec](attachments/0123456789abcdef.png)");
  assert.deepEqual([made.state, made.source, made.type, made.plan], ["queued", "flows", undefined, undefined]);
  assert.match(made.body, /attachments\/0123456789abcdef\.png/, "attachments stay in the request");
  await assert.rejects(() => createFlowEdit(factory, " "), /say what should change/);
  const context = (source) => triageContext({ backlog: () => "" }, { priority: "medium", source, thread: [] });
  assert.match(context("flows"), /Edit with a prompt.*"workflow": true/s);
  assert.doesNotMatch(context("human"), /Edit with a prompt/);
});

test("rewire works from triage's plan with the request under it, or from the factory's own instruction", async () => {
  const request = { id: "I-1", type: "flows", body: "Make Ship deploy.", plan: "### Goal\nShip deploys.", feedback: "" };
  const [def, args] = await stageCall(factory, "build", request);
  assert.equal(def, "rewire");
  assert.equal(args.instruction, "### Goal\nShip deploys.\n\n---\nThe request:\n\nMake Ship deploy.");
  assert.equal((await stageCall(factory, "build", { ...request, plan: request.body }))[1].instruction, "Make Ship deploy.");
});
