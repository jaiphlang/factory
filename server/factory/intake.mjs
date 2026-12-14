// How issues enter besides the UI, the API, import schedules and the drop folder (dropfolder.mjs):
// workflow edits by prompt, and the first-start workflow edit. And what triage
// makes of a request once it has read it against the backlog.


import { ActionError } from "../core/errors.mjs";
import { checkForm } from "../core/form.mjs";
import { isPriority, normalizePriority, recordFieldChange } from "./fields.mjs";
import { readSafety } from "../core/safety.mjs";
import { statusOf } from "../core/status.mjs";
import { clip } from "../core/text.mjs";
import { auditOrigin } from "./audits.mjs";

// For stages.mjs, which is at its import cap: the tier build and review get.
export { safetyTier } from "./agent-policy.mjs";

// States after which nothing more happens to an issue.
export const CLOSED_STATES = ["done", "reverted", "rejected", "split"];

// The thread kind of the note an issue gets when one it waited for closed
// (dependents.mjs). Triage reads these notes whoever wrote them, so it
// knows why the issue came back.
export const DEPENDENCY_NOTE = "dependency closed";

// What the factory proposes on its first start in a repository.
const ADAPT_TITLE = "Adapt the factory workflows to this repository";
const ADAPT_INSTRUCTION = `The workflows in .jaiph/factory/flows are the factory's defaults, just copied into this repository. Adapt them to this repository.

Look at:
- the agent instructions and contribution docs (AGENTS.md, CLAUDE.md, CONTRIBUTING.md, README);
- how the project is built, tested and linted, and what CI runs;
- where source, tests and documentation live;
- any Jaiph workflows that already exist under .jaiph/ outside .jaiph/factory.

Then adjust the prompts and scripts in .jaiph/factory/flows so the builder, the reviewer and the auditors follow this repository's conventions. For example: name the real test commands and directories in the builder's rules, tell the reviewer what this project's maintainers block, point the docs audit at the real documentation, and drop checks that do not apply here. Where an existing workflow or library in .jaiph/ already does a step well, import and call it instead of duplicating it. Update docs_paths and the schedule arguments in .jaiph/factory/factory.json to match.

Keep the factory's convention:
- every def in the contract keeps its name, parameters, and result fields;
- agent work happens in the scratch clone and leaves a patch; no def commits, pushes, or writes to the workspace except the host defs that already do;
- do not remove or weaken the check command, the reviewing agent, or any refusal.

Keep the change small and say in a comment why each adjustment was made. If the defaults already fit, change nothing and say so.`;

export async function createFlowEdit(factory, instruction, by = "human") {
  const text = String(instruction ?? "").trim();
  if (!text) throw new ActionError("say what should change in the workflows");
  const title = `Edit flows: ${text.split("\n")[0]}`.slice(0, 120);
  // Triage plans it like any request, told that it asks for a workflow
  // edit (stages.mjs triageContext). Its workflow tasks go to rewire, and
  // their plan and patch always wait for a human (applyPlan).
  return factory.store.createIssue({ title, body: text, source: "flows", state: "queued", by });
}

// On the first start in a repository, file a workflow edit that adapts the
// default workflows to it. Like any workflow edit it skips triage, and the
// result is a patch a human reviews; rejecting it keeps the defaults.
export async function proposeAdaptation(factory) {
  if (factory.store.state.adapt_proposed || factory.store.listIssues().length) return;
  factory.store.state.adapt_proposed = true;
  await factory.store.createIssue({ title: ADAPT_TITLE, body: ADAPT_INSTRUCTION, source: "init", state: "ready", type: "flows", plan: ADAPT_INSTRUCTION, safety: 1, by: "factory" });
}

// ---- triage --------------------------------------------------------------
//
// Triage works like a product owner who knows the backlog: one request can
// become one plan (the usual case), several issues, or a new plan for an
// issue that has not been built yet. Every plan still goes through the plan
// gate, and nothing here can make a patch merge with less review than its
// own request would have had.

// An issue triage may give a new plan: one nobody has started building.
export const FOLDABLE = ["queued", "needs_info", "plan_review", "ready"];

// An issue the builder sent to needs_info with its question keeps the patch
// it built on a guess, so it has started: folding it into another request,
// delegating it, or closing it as unstarted would drop that patch unseen.
// (A child factory's failure also lands in needs_info; its old patch, if
// any, is not this kind of work, so it may be delegated again.)
export const holdsPatch = (issue) => issue.state === "needs_info" && Boolean(issue.patch) && !issue.delegated;

// Whether the issue's stored patch is the work a build left when it was
// stopped at its time budget, and the next build starts from it. A build
// from a clean base (`fresh`) does not.
export const resumesPartial = (issue) => issue.patch?.stage === "partial" && !issue.fresh;
export const MAX_TASKS = 8;

const TIERS = ["quick", "deep"];
const EFFORTS = ["low", "medium", "high"];

// The tasks of a planned or split triage result: an array of records
// (flows/triage.jh's returns schema). Jaiph checks the shape; this checks
// what the factory relies on.
export function triageTasks(factory, result) {
  const tasks = result.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) throw new Error(`triage answered ${result.status} with no tasks`);
  if (tasks.length > MAX_TASKS) throw new Error(`triage asked for ${tasks.length} tasks; at most ${MAX_TASKS} are allowed at once`);
  return tasks.map((task, index) => {
    const plan = String(task?.plan ?? "").trim();
    if (!plan) throw new Error(`triage task ${index + 1} has no plan`);
    return {
      title: String(task.title ?? "").replace(/\s+/g, " ").trim().slice(0, 200) || `Part ${index + 1}`,
      kind: String(task.kind ?? ""),
      // Workflows from before safety still answer risk (readSafety).
      safety: readSafety(task),
      // "" keeps the agent defaults.
      tier: TIERS.includes(task.tier) ? task.tier : "",
      effort: EFFORTS.includes(task.effort) ? task.effort : "",
      // "" keeps the issue's priority: the requester's choice, or medium.
      priority: isPriority(String(task.priority ?? "").trim().toLowerCase()) ? String(task.priority).trim().toLowerCase() : "",
      summary: String(task.summary ?? ""),
      plan,
      existing: String(task.existing ?? "").trim().toUpperCase(),
      after: String(task.after ?? "").trim().toUpperCase(),
      // The child factory this part is for, or "". Checked against the
      // configured children when the plan is applied.
      child: String(task.child ?? "").trim().toLowerCase(),
      // A change under .jaiph/, which only a workflow edit (rewire) may make.
      workflow: task.workflow === true,
      note: "",
    };
  });
}

// A workflow edit's safety, whatever triage rated: the factory's own gates
// change, so rewire runs deep and every patch waits for a human (gates.mjs).
const WORKFLOW_SAFETY = 1;

// The state a planned issue goes to: plan review, or straight to building.
export function planGate(factory, safety) {
  return safety < factory.policy.min_safety ? "plan_review" : "ready";
}

async function applyPlan(factory, issue, task, by, note) {
  // Triage decides which stage builds it: rewire for a change under
  // .jaiph/, build for the rest. A submitted patch stays a patch.
  if (issue.type !== "patch") issue.type = task.workflow ? "flows" : "change";
  if (task.workflow) {
    task.safety = WORKFLOW_SAFETY;
    issue.child = "";
  }
  issue.title = task.title;
  issue.kind = task.kind;
  recordFieldChange(issue, "safety", task.safety, "triage");
  recordFieldChange(issue, "tier", task.tier ?? "", "triage");
  recordFieldChange(issue, "effort", task.effort ?? "", "triage");
  issue.summary = task.summary || issue.summary;
  issue.plan = task.plan;
  // Triage changes the priority only when it says so, and the plan shows it.
  const was = normalizePriority(issue.priority);
  if (task.priority && task.priority !== was) issue.plan = `${task.plan.trimEnd()}\n\nPriority: ${task.priority} (was ${was}).`;
  recordFieldChange(issue, "priority", task.priority || was, "triage");
  issue.question = "";
  issue.form = null;
  // A new plan starts a fresh list of change requests (requests.mjs).
  issue.requests_from = (issue.thread ?? []).length;
  // A submitted patch is the work already: past the plan gate it skips the build.
  // A workflow plan always waits for a human, so a request routed to
  // rewire is never built unseen.
  const gate = task.workflow ? "plan_review" : factory.planGate(task.safety);
  const to = gate === "ready" && issue.type === "patch" ? "built" : gate;
  // Build never reads this plan. Mark ids named in it before it is saved,
  // the same scan referencedIssues uses (stages.mjs).
  if (to === "built") factory.inheritReferenceMarks(issue);
  const passed = to === "built" ? "plan auto-approved, the submitted patch skips the build and goes to agent review" : "plan auto-approved";
  await factory.store.transition(issue, to, by, `${note}; ${to === "plan_review" ? "plan needs approval" : passed} (safety ${task.safety})`);
}

// Triage answers planned (one task), split (several, or one folded into
// an existing issue), needs_info (a question) or declined.
export async function settleTriage(factory, issue, result) {
  const status = statusOf("triage", result);
  const reason = String(result.reason ?? "").trim();
  if (status === "needs_info") {
    if (reason) issue.summary = reason;
    issue.question = String(result.question ?? "");
    // A form that does not pass the checks is dropped: the question stays free text.
    const { form, problem } = checkForm(result.form);
    issue.form = form;
    if (problem) factory.log(`${issue.id}: triage's form was dropped, the question stays free text (${problem})`);
    await factory.store.say(issue, "agent", "question", issue.question);
    await factory.store.transition(issue, "needs_info", "agent", "triage needs an answer");
    return;
  }
  if (status === "declined") {
    if (reason) issue.summary = reason;
    await factory.store.say(issue, "agent", "declined", reason || "Triage gave no reason.");
    await factory.store.transition(issue, "rejected", "agent", "declined at triage");
    return;
  }

  const tasks = factory.triageTasks(result);
  // A submitted patch is one change: never split, never folded into another issue.
  if (issue.type === "patch") {
    tasks.splice(1);
    tasks[0].existing = "";
    tasks[0].child = "";
    tasks[0].workflow = false;
  }
  if (status === "planned" && (tasks.length !== 1 || tasks[0].existing)) {
    throw new Error(`triage answered planned with ${tasks.length} task(s)${tasks[0].existing ? `, folded into ${tasks[0].existing}` : ""}; planned is one new task, split is the rest`);
  }
  const taken = new Set();
  for (const task of tasks) {
    if (!task.existing) continue;
    const target = factory.store.getIssue(task.existing);
    const fits = target && !task.workflow && target.id !== issue.id && !["flows", "patch"].includes(target.type) && FOLDABLE.includes(target.state) && !holdsPatch(target) && !taken.has(target.id);
    if (fits) {
      taken.add(target.id);
    } else {
      const why = task.workflow ? "a workflow edit is an issue of its own" : !target ? "no such issue" : holdsPatch(target) ? "it holds a patch waiting for an answer" : target.state;
      task.note = `${task.existing} could not take it (${why}), so it is a new issue`;
      task.existing = "";
    }
  }

  // One new task is planned on this issue: a planned answer, or a split
  // whose fold was refused above.
  if (tasks.length === 1 && !tasks[0].existing) {
    const after = factory.dependency(tasks[0].after, issue.id);
    const refusal = after ? factory.afterRefusal?.(issue.id, after) ?? "" : "";
    if (refusal) tasks[0].note = tasks[0].note ? `${tasks[0].note}; ${refusal}` : refusal;
    recordFieldChange(issue, "after", refusal ? "" : after, "triage");
    issue.child = assignChild(factory, tasks[0], untrustedOrigin(issue));
    await applyPlan(factory, issue, tasks[0], "agent", tasks[0].note ? `${tasks[0].note}; planned` : "planned");
    return;
  }
  factory.checkSplitOrder?.(tasks);
  // The split issue keeps how triage cut it, and the lowest safety of its parts.
  if (reason) issue.summary = reason;
  issue.kind = tasks[0].kind;
  recordFieldChange(issue, "safety", Math.min(...tasks.map((task) => task.safety)), "triage");
  await factory.splitIssue(issue, tasks);
}

// The child a task named, when this factory has that child. An unknown id
// is dropped and the part stays here, with a note saying so. Untrusted
// input stays here too: a child would treat it as trusted.
function assignChild(factory, task, untrusted = "") {
  const named = String(task.child ?? "").trim();
  if (!named || task.workflow) return "";
  const known = untrusted ? "" : (factory.knownChild?.(named) ?? "");
  if (known) return known;
  const note = untrusted
    ? `${named} is not used: untrusted input stays in this factory, where a human reviews the patch`
    : `${named} is not a child of this factory, so this part stays here`;
  task.note = task.note ? `${task.note}; ${note}` : note;
  return "";
}

// An issue id this one may wait for, or "".
export function dependency(factory, id, self) {
  const target = id && id !== self ? factory.store.getIssue(id) : null;
  return target && !["rejected", "reverted", "split"].includes(target.state) ? target.id : "";
}

export const untrustedOrigin = (issue) => (issue.external && !issue.external.trusted ? issue.id : issue.untrusted);

// Untrusted input and audit findings stay marked wherever they go, folded
// in or referenced, so neither merges without a human. Returns the
// untrusted origin of `from`, or "".
export function inheritMarks(target, from) {
  const untrusted = untrustedOrigin(from);
  if (untrusted && !target.untrusted) target.untrusted = untrusted;
  const audited = auditOrigin(from);
  if (audited && !target.audited) target.audited = audited;
  return untrusted;
}

// Turns one request into several issues, some of them existing ones. Each
// part is changed on a draft of it (store.draft) and written by the store.
export async function splitIssue(factory, issue, tasks) {
  const untrusted = untrustedOrigin(issue);
  const audited = auditOrigin(issue);
  const drafted = (target) => factory.store.draft?.(target) ?? target;
  const placed = [];
  for (const task of tasks) {
    if (task.existing) {
      const target = drafted(factory.store.getIssue(task.existing));
      target.body = `${target.body}\n\n---\nAdded by triage from ${issue.id} (${issue.title}):\n\n${issue.body}`.trim();
      inheritMarks(target, issue);
      await factory.store.say(target, "agent", "combined", `Triage folded ${issue.id} into this issue and rewrote the plan. ${task.summary}`.trim());
      await applyPlan(factory, target, task, "agent", `plan rewritten to include ${issue.id}`);
      placed.push(target);
      continue;
    }
    placed.push(drafted(await factory.store.createIssue({
      title: task.title,
      body: `${task.summary}\n\n---\nSplit by triage from ${issue.id} (${issue.title}). The original request:\n\n${issue.body}`.trim(),
      source: issue.source,
      state: "queued",
      by: "agent",
      note: `split from ${issue.id} by triage`,
      kind: task.kind,
      safety: task.safety,
      tier: task.tier,
      effort: task.effort,
      priority: issue.priority,
      summary: task.summary,
      parent: issue.id,
      external: issue.external ? { ...issue.external, reported: "" } : null,
      child: assignChild(factory, task, untrusted),
      untrusted,
      audited,
    })));
  }

  // `after` may name another task by its number in the list.
  for (const [index, task] of tasks.entries()) {
    const target = placed[index];
    const sibling = /^\d+$/.test(task.after) ? placed[Number(task.after) - 1] : null;
    recordFieldChange(target, "after", sibling ? (sibling.id === target.id ? "" : sibling.id) : factory.dependency(task.after, target.id), "triage");
    if (!task.existing) await applyPlan(factory, target, task, "agent", task.note || `planned as part of ${issue.id}`);
    else await factory.store.saveIssue(target);
  }

  issue.children = placed.map((target) => target.id);
  const lines = tasks.map((task, index) => `- ${placed[index].id}: ${task.title}${task.existing ? " (an existing issue, plan rewritten)" : ""}${placed[index].child ? ` for ${placed[index].child}` : ""}${placed[index].after ? `, after ${placed[index].after}` : ""}`);
  await factory.store.say(issue, "agent", "split", `${issue.summary}\n\n${lines.join("\n")}`.trim());
  await factory.store.transition(issue, "split", "agent", `split into ${issue.children.join(", ")}`);
}
