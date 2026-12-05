// How one change to an issue is described: a recipe, `(draft, op) => {}`,
// that sets fields on the draft and may call op.transition(to, by, note) and
// op.say(by, kind, text). The ledger's store applies it to a copy and writes
// that (ledger/index.mjs update); a stand-in store in a test applies it to
// its plain issue in place. See docs/ledger-store.md.

import { LedgerConflict } from "./errors.mjs";

export { LedgerConflict };

// The states an issue does not leave on its own (CLOSED_STATES in
// factory/intake.mjs, which a test keeps equal to this).
export const CLOSED = ["done", "reverted", "rejected", "split"];

// What a recipe may do to its draft besides setting fields. `states`, when
// given, is every state an issue may be in.
//
// A transition out of a closed state into an open one is refused as a
// conflict: since writes wait their turn, it is a step that read the issue
// open and wrote after someone closed it, and it would bring the issue back.
// The one deliberate way back is op.reopen, a person's Reopen.
export function draftOps(draft, states = null) {
  const move = (to, by, note) => {
    if (states && !states.includes(to)) throw new Error(`unknown issue state: ${to}`);
    (draft.history ??= []).push({ at: new Date().toISOString(), from: draft.state, to, by, note });
    draft.state = to;
  };
  return {
    transition(to, by, note = "") {
      if (CLOSED.includes(draft.state) && !CLOSED.includes(to)) {
        throw Object.assign(new LedgerConflict(`${draft.id} is ${draft.state}; a step that read it open would move it to ${to}`), { late: true });
      }
      move(to, by, note);
    },
    reopen(to, by, note = "") {
      move(to, by, note);
    },
    say(by, kind, text) {
      (draft.thread ??= []).push({ at: new Date().toISOString(), by, kind, text: String(text) });
    },
  };
}

export function applyRecipe(draft, recipe, states = null) {
  const done = recipe(draft, draftOps(draft, states));
  if (done && typeof done.then === "function") throw new Error("an update recipe must not be async");
  return draft;
}

// Throws LedgerConflict when `expect` ({ field: value } or a function of the
// issue) does not hold for the issue as it is now.
export function checkExpected(issue, expect) {
  if (!expect) return;
  const holds = typeof expect === "function" ? expect(issue) : Object.entries(expect).every(([key, value]) => issue[key] === value);
  if (!holds) throw new LedgerConflict(`${issue.id} changed: it is ${issue.state} now`);
}

// update() for a store that holds plain issues: checks `expect`, then applies
// the recipe to the issue itself. `find(id)` looks an id up.
export function updateInPlace(find, ref, recipe = () => {}, { expect } = {}) {
  const issue = typeof ref === "string" ? find(ref) : ref;
  if (!issue) throw new Error(`no such issue: ${ref}`);
  checkExpected(issue, expect);
  return applyRecipe(issue, recipe);
}
