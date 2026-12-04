import assert from "node:assert/strict";
import { test } from "node:test";

import { issueOfRun } from "./runs.mjs";
import { updateInPlace } from "../core/recipe.mjs";

test("a run names its issue from the active entry or issue.runs, else none", () => {
  const store = {
    update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
    draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
    state: { active: [{ run_id: "r1", issue: "I-0001" }, { run_id: "r4", schedule: "nightly" }] },
    listIssues: () => [
      { id: "I-0002", runs: [{ run_id: "r2" }] },
      { id: "I-0003", runs: [{ run_id: "r3" }] },
    ],
  };
  assert.equal(issueOfRun(store, "r1"), "I-0001");
  assert.equal(issueOfRun(store, "r2"), "I-0002");
  assert.equal(issueOfRun(store, "r4"), undefined);
  assert.equal(issueOfRun(store, "r9"), undefined);
});
