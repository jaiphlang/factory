// The issues that wait for an issue (`after`), directly or further down the
// chain, and what happens to them when that issue closes without landing:
// rejected by a human, declined or split at triage, or reverted with Undo.

import { ActionError } from "../core/errors.mjs";
import { clip } from "../core/text.mjs";
import { CLOSED_STATES, DEPENDENCY_NOTE } from "./intake.mjs";

const CHOICES = ["triage", "reject"];

// Every open issue that waits for `id`, nearest first: A <- B <- C lists B
// and C. A closed issue stays as it is, so the walk does not go through it.
// A landing is never cut off: it writes to the clone and ends on its own.
// A part for a child factory is left out: its chain holds it (chain.mjs).
export function dependentsOf(factory, id) {
  const open = factory.store.listIssues().filter((issue) => !CLOSED_STATES.includes(issue.state) && issue.state !== "landing" && !issue.child);
  const found = [];
  const seen = new Set([id]);
  for (let index = -1; index < found.length; index++) {
    const target = index < 0 ? id : found[index].id;
    for (const issue of open) {
      if (issue.after !== target || seen.has(issue.id)) continue;
      seen.add(issue.id);
      found.push(issue);
    }
  }
  return found;
}

// The choice for each dependent from a `dependents` map such as
// {"I-0153": "reject"}. A dependent missing from the map goes back to
// triage; an id that does not depend on the issue, or any other choice, is
// refused before anything changes.
export function dependentChoices(factory, issue, map = {}) {
  if (map === null || typeof map !== "object" || Array.isArray(map)) throw new ActionError(`dependents must be an object such as {"I-0001": "triage"}`);
  const dependents = factory.dependentsOf(issue.id);
  for (const [id, choice] of Object.entries(map)) {
    if (!dependents.some((other) => other.id === id)) throw new ActionError(`${id} does not wait for ${issue.id}`);
    if (!CHOICES.includes(choice)) throw new ActionError(`the choice for ${id} must be "triage" or "reject", not ${JSON.stringify(choice)}`);
  }
  return dependents.map((other) => ({ issue: other, choice: map[other.id] ?? "triage" }));
}

// Applies each choice once. `how` says what happened to the closed issue,
// such as "rejected: <reason>" or "reverted"; `reason` is the human's note.
export async function settleDependents(factory, closed, choices, { how, reason = "", by }) {
  for (const { issue, choice } of choices) {
    // A person's choice cancels a run in flight first, as a note does, so the
    // tick does not start a second one. The factory's own release leaves a
    // dependent that already has a run: `after` stays set once the
    // dependency lands, so such a run was started on purpose.
    const running = factory.store.state.active.some((item) => item.issue === issue.id || item.batch?.includes(issue.id));
    if (running && by === "factory") continue;
    await factory.cancelActiveRun(issue, { caller: "human", reason: `${by} chose ${choice} for ${issue.id} when ${closed.id} was ${how}` });
    if (choice === "reject") {
      await factory.store.update(issue, (draft, op) => {
        op.say(by, "rejected", `Rejected with ${closed.id}${reason ? `: ${reason}` : ""}`);
        op.transition("rejected", by, `rejected with ${closed.id}`);
      });
      continue;
    }
    const note = `${closed.id}, which this issue waited for, was ${how}`;
    await factory.store.update(issue, (draft, op) => {
      draft.after = "";
      op.say(by, DEPENDENCY_NOTE, note);
      // A delegated issue stays with its child, as it does after a note.
      if (draft.state !== "delegated") op.transition("queued", by, clip(note, 300));
    });
  }
}

// When an issue closes another way, what waited for it goes back to triage.
export async function releaseDependents(factory, closed, how) {
  await factory.settleDependents(closed, factory.dependentChoices(closed), { how, by: "factory" });
}
