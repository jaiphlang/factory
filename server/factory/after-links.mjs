// What a person or triage may set `after` to, and what waiting for it means
// to an issue. The rules are the scheduler's (scheduler.mjs); this file is
// where the factory acts on them: it refuses an `after` that would close a
// cycle, and sends an issue whose dependency closed to a person.

import { recordFieldChange } from "./fields.mjs";
import { WaitGraph, afterWait } from "./scheduler.mjs";

// The issue a ready issue (or an approved submitted patch, which skips the
// build) still waits for, or null; the scheduler's `after` rule decides
// (afterWait in schedule/after.mjs). A dependency that will never be done
// sends the issue to a human.
export async function waitingFor(factory, issue) {
  const wait = afterWait(issue, (id) => factory.store.getIssue(id));
  if (!wait) return null;
  if (!wait.gone) return wait.target;
  const { target } = wait;
  const verb = issue.state === "ready" ? "built" : "integrated";
  const draft = factory.store.draft(issue);
  recordFieldChange(draft, "after", "", "waitingFor");
  await factory.needsAttention(draft, draft.state, `This issue was to be ${verb} after ${target?.id ?? "another issue"}, which ${wait.gone}. Retry to ${verb === "built" ? "build" : "integrate"} it anyway, or reject it.`, `${target?.id ?? "its dependency"} ${wait.gone}`);
  // No run failed: the page offers Retry, not a build.
  await factory.store.update(draft, (next) => {
    next.after_closed = target?.id ?? draft.id;
  });
  return null;
}

// Sends every ready issue and approved patch whose `after` closed without
// landing to a person, once, before the scheduler decides on the rest.
export async function releaseClosedAfter(factory, issues) {
  for (const issue of issues) {
    if (issue.after && (issue.state === "ready" || (issue.state === "approved" && issue.type === "patch"))) await waitingFor(factory, issue);
  }
}

// The wait graph of the open issues, with what `self` waits for set aside:
// triage is about to set it again.
function graphWithout(factory, ...selves) {
  const open = (factory.store.listIssues?.() ?? []).map((issue) => (selves.includes(issue.id) ? { ...issue, after: "" } : issue));
  return new WaitGraph(open);
}

// A split whose order would make a part wait for one that waits for it, or
// for itself, is rejected with the sentence that names the two parts. Parts
// are named by their number in the list ("part 2"); an `after` may name a
// part by number or an existing issue.
export function checkSplitOrder(factory, tasks) {
  const node = (task, index) => task.existing || `part ${index + 1}`;
  const graph = graphWithout(factory, ...tasks.map((task) => task.existing).filter(Boolean));
  for (const [index, task] of tasks.entries()) {
    graph.byId.set(node(task, index), { id: node(task, index), state: "queued" });
  }
  for (const [index, task] of tasks.entries()) {
    const sibling = /^\d+$/.test(task.after) ? tasks[Number(task.after) - 1] : null;
    const target = sibling ? node(sibling, Number(task.after) - 1) : factory.dependency(task.after, node(task, index));
    if (!target) continue;
    const refusal = graph.addAfter(node(task, index), target);
    if (refusal) throw new Error(`triage ordered the split so that ${refusal}`);
  }
}

// The sentence that refuses `waiter` waiting for `target`, or "": the
// target already waits for the waiter, directly or through other issues.
export function afterRefusal(factory, waiter, target) {
  return graphWithout(factory, waiter).refusal(waiter, target);
}
