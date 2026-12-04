// Order across child factories. Triage assigns each part a child and links
// them with `after`. A part is delegated only once the part it waits for
// has landed in that child's clone. A failure leaves the rest held, with
// the same sentence an issue shows when it waits on another (the scheduler,
// scheduler.mjs, decides both).

import { allChildren } from "./remote.mjs";
import { chainReason as reasonFor, chainStuck as stuck, landed } from "./scheduler.mjs";

// A child id this factory actually has, or "".
export function knownChild(factory, id) {
  const name = String(id ?? "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(name) || !Array.isArray(factory.config?.children)) return "";
  return allChildren(factory).some((child) => child.id === name) ? name : "";
}

async function remember(factory, issue, text) {
  if ((issue.hold ?? "") === text) return;
  if (!text && issue.hold == null) return;
  await factory.store.update(issue, (draft) => {
    draft.hold = text;
  });
}

// The split request names the part that failed or was rejected, with the
// same sentence the waiting part shows. A chain that is merely running
// names nothing here: each part already shows what it waits for.
async function noteParents(factory, issues) {
  for (const parent of issues) {
    if (parent.state !== "split") continue;
    let text = "";
    for (const id of parent.children ?? []) {
      const part = factory.store.getIssue(id);
      if (!part?.child || !part.after) continue;
      const target = factory.store.getIssue(part.after);
      if (!stuck(target)) continue;
      text = reasonFor(target, part.after);
      break;
    }
    await remember(factory, parent, text);
  }
}

// A part filed because its predecessor looked landed. Reject after the
// child reported done sends it back to ready. The child's issue id is kept
// so a later release follows that issue instead of filing another.
async function holdBack(factory, issue, why) {
  const record = issue.delegated;
  await factory.store.update(issue, (draft, op) => {
    draft.delegated = record?.issue
      ? { child: record.child, issue: record.issue, state: "held", error: "", ...(record.at ? { at: record.at } : {}) }
      : null;
    op.transition("ready", "factory", why);
  });
}

// Delegates every ready part whose predecessor has landed. One that is
// still waiting, or whose predecessor failed or was rejected, stays ready.
export async function advanceChains(factory, issues = factory.store.listIssues()) {
  for (const issue of issues) {
    if (issue.state !== "delegated" || !issue.child || !issue.after) continue;
    const target = factory.store.getIssue(issue.after);
    if (landed(target) || !stuck(target)) continue;
    await holdBack(factory, issue, reasonFor(target, issue.after));
  }
  for (const issue of issues) {
    if (issue.state !== "ready" || !issue.child) continue;
    const target = issue.after ? factory.store.getIssue(issue.after) : null;
    if (issue.after && !landed(target)) {
      await remember(factory, issue, "");
      continue;
    }
    try {
      await factory.delegate(issue.id, issue.child);
      await remember(factory, issue, "");
    } catch (error) {
      if (issue.hold !== error.message) factory.log(`chain ${issue.id}: ${error.message}`);
      await remember(factory, issue, error.message);
    }
  }
  await noteParents(factory, issues);
}
