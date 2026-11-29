// The wait graph: every wait between issues is an edge from the issue that
// waits to the issue it waits for. This file is the only place edges are
// added or read. An edge that would close a cycle is refused before it is
// added, so a cycle cannot form: `after` is refused with a sentence, and the
// overlap and lane holds simply do not hold (the dependency wins).
//
//   waiter ──after──▶ target     a person or triage set it, kept in the ledger
//   waiter ──hold───▶ target     overlap or lane: computed each time, never stored

import { CLOSED_STATES } from "../intake.mjs";

// An issue that can still be waited for: it exists and has not closed.
export const waitable = (issue) => Boolean(issue) && !CLOSED_STATES.includes(issue.state);

export class WaitGraph {
  // `issues`: the open issues, as stored. Their `after` links are edges.
  constructor(issues = []) {
    this.byId = new Map(issues.map((issue) => [issue.id, issue]));
    this.out = new Map();
    for (const issue of issues) {
      if (issue.after && issue.after !== issue.id && waitable(issue) && waitable(this.byId.get(issue.after))) this.#add(issue.id, issue.after);
    }
  }

  #add(waiter, target) {
    if (!this.out.has(waiter)) this.out.set(waiter, new Set());
    this.out.get(waiter).add(target);
  }

  // The path of waits from `from` to `to`, both ends included, or null.
  path(from, to) {
    const seen = new Set([from]);
    const walk = (id, trail) => {
      if (id === to) return trail;
      for (const next of this.out.get(id) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        const found = walk(next, [...trail, next]);
        if (found) return found;
      }
      return null;
    };
    return walk(from, [from]);
  }

  // The sentence that refuses `waiter` waiting for `target`, or "" when the
  // edge closes no cycle.
  refusal(waiter, target) {
    if (waiter === target) return `${waiter} cannot wait for itself`;
    const back = this.path(target, waiter);
    if (!back) return "";
    const through = back.slice(1, -1);
    return `${waiter} cannot wait for ${target}: ${target} already waits for ${waiter}${through.length ? `, through ${through.join(", ")}` : ""}`;
  }

  // Adds an `after` edge; returns the refusal, "" when it was added.
  addAfter(waiter, target) {
    const refusal = this.refusal(waiter, target);
    if (!refusal) this.#add(waiter, target);
    return refusal;
  }

  // Adds an overlap or lane hold; false (and nothing added) when `target`
  // already waits for `waiter`, directly or through `after`.
  addHold(waiter, target) {
    if (this.refusal(waiter, target)) return false;
    this.#add(waiter, target);
    return true;
  }

  // One cycle, as the ids in order (the first repeated at the end), or null.
  cycle() {
    const state = new Map();
    const visit = (id, trail) => {
      if (state.get(id) === "open") return [...trail.slice(trail.indexOf(id)), id];
      if (state.get(id) === "done") return null;
      state.set(id, "open");
      for (const next of this.out.get(id) ?? []) {
        const found = visit(next, [...trail, id].slice(0));
        if (found) return found;
      }
      state.set(id, "done");
      return null;
    };
    for (const id of this.out.keys()) {
      const found = visit(id, []);
      if (found) return found;
    }
    return null;
  }
}

// Why `waiter` may not wait for `target` (`after`), or "". Chains of `after`
// count: A <- B <- C refuses A waiting for C.
export function afterRefusal(issues, waiter, target) {
  return new WaitGraph(issues).refusal(waiter, target);
}
