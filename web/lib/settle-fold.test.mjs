import assert from "node:assert/strict";
import { test } from "node:test";

import { foldSettle, settleLine, stripRatingNote } from "./settle-fold.js";

const field = (field, to, by = "triage") => ({ kind: "field", entry: { by, field, from: "", to } });
const state = (to, note = "planned") => ({ kind: "state", entry: { by: "agent", to, note } });

test("stripRatingNote drops a trailing (safety N), or (risk N) from before safety, and leaves other notes", () => {
  assert.equal(stripRatingNote("planned; plan needs approval (safety 4)"), "planned; plan needs approval");
  assert.equal(stripRatingNote("planned; plan needs approval (risk 7)"), "planned; plan needs approval");
  assert.equal(stripRatingNote("triage needs an answer"), "triage needs an answer");
  assert.equal(stripRatingNote(undefined), undefined);
});

test("settleLine is the note, then risk, priority, tier, effort, after", () => {
  const fields = [
    { field: "effort", to: "medium" },
    { field: "after", to: "I-0042" },
    { field: "risk", to: "7" },
    { field: "tier", to: "quick" },
    { field: "priority", to: "high" },
  ];
  assert.equal(
    settleLine("planned; plan needs approval (risk 7)", fields),
    "planned; plan needs approval · risk 7 · high priority · quick tier · medium effort · after I-0042",
  );
});

test("settleLine omits an empty value and keeps the last write of a field", () => {
  assert.equal(
    settleLine("planned", [{ field: "risk", to: "2" }, { field: "risk", to: "7" }, { field: "after", to: "" }]),
    "planned · risk 7",
  );
});

test("foldSettle folds triage fields into a settle and skips a settle message", () => {
  const folded = foldSettle([
    field("risk", "7"),
    { kind: "message", entry: { kind: "question", text: "Which database?" } },
    state("needs_info", "triage needs an answer"),
  ]);
  assert.equal(folded.length, 2);
  assert.equal(folded[0].kind, "message");
  assert.equal(folded[1].kind, "state");
  assert.deepEqual(folded[1].fields.map((entry) => entry.field), ["risk"]);
});

test("a state that is not a settle leaves the fields as rows", () => {
  const folded = foldSettle([field("risk", "7"), state("building", "starting build")]);
  assert.equal(folded[0].kind, "field");
  assert.equal(folded[1].kind, "state");
  assert.equal(folded[1].fields, undefined);
});

test("a later plan approved after a settle stays its own row", () => {
  const folded = foldSettle([field("risk", "7"), state("plan_review"), state("ready", "plan approved")]);
  assert.equal(folded.length, 2);
  assert.equal(folded[0].fields[0].to, "7");
  assert.equal(folded[1].entry.note, "plan approved");
  assert.equal(folded[1].fields, undefined);
});
