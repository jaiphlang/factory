import assert from "node:assert/strict";
import { test } from "node:test";

import { PARENT_UNREAD, readParentPolicy, tightenPolicy } from "./tighten.mjs";

const PARENT = { risk_threshold: 3, auto_merge: "low", auto_merge_max_lines: 200, sensitive_paths: ["secrets/"] };
const OWN = { risk_threshold: 3, auto_merge: "low", auto_merge_max_lines: 200, sensitive_paths: ["secrets/"], max_agents: 4 };

test("a looser risk threshold is ignored and a stricter one applies", () => {
  const looser = tightenPolicy(PARENT, { ...OWN, risk_threshold: 8 }, ["risk_threshold"]);
  assert.equal(looser.values.risk_threshold, 3);
  assert.equal(looser.sources.risk_threshold, "parent");
  assert.match(looser.notes.risk_threshold, /8 is above the parent's 3, so 3 applies/);

  const stricter = tightenPolicy(PARENT, { ...OWN, risk_threshold: 1 }, ["risk_threshold"]);
  assert.equal(stricter.values.risk_threshold, 1);
  assert.equal(stricter.sources.risk_threshold, "own");
  assert.equal(stricter.notes.risk_threshold, undefined);

  const same = tightenPolicy(PARENT, OWN, ["risk_threshold"]);
  assert.equal(same.values.risk_threshold, 3);
  assert.equal(same.sources.risk_threshold, "parent", "an equal value is not stricter");
});

test("a looser line limit is ignored and a stricter one applies", () => {
  const looser = tightenPolicy(PARENT, { ...OWN, auto_merge_max_lines: 800 }, ["auto_merge_max_lines"]);
  assert.equal(looser.values.auto_merge_max_lines, 200);
  assert.equal(looser.sources.auto_merge_max_lines, "parent");
  assert.match(looser.notes.auto_merge_max_lines, /800 is above the parent's 200, so 200 applies/);

  const stricter = tightenPolicy(PARENT, { ...OWN, auto_merge_max_lines: 50 }, ["auto_merge_max_lines"]);
  assert.equal(stricter.values.auto_merge_max_lines, 50);
  assert.equal(stricter.sources.auto_merge_max_lines, "own");
  assert.equal(stricter.notes.auto_merge_max_lines, undefined);
});

test("sensitive paths are joined, and a path the parent lists cannot be dropped", () => {
  const extra = tightenPolicy(PARENT, { ...OWN, sensitive_paths: ["secrets/", "deploy/"] }, ["sensitive_paths"]);
  assert.deepEqual(extra.values.sensitive_paths, ["secrets/", "deploy/"]);
  assert.equal(extra.sources.sensitive_paths, "own");
  assert.equal(extra.notes.sensitive_paths, undefined);

  const shorter = tightenPolicy(PARENT, { ...OWN, sensitive_paths: [] }, ["sensitive_paths"]);
  assert.deepEqual(shorter.values.sensitive_paths, ["secrets/"]);
  assert.equal(shorter.sources.sensitive_paths, "parent");
  assert.match(shorter.notes.sensitive_paths, /secrets\/ stays; a shorter list does not drop it/);

  const both = tightenPolicy(PARENT, { ...OWN, sensitive_paths: ["deploy/"] }, ["sensitive_paths"]);
  assert.deepEqual(both.values.sensitive_paths, ["secrets/", "deploy/"]);
  assert.equal(both.sources.sensitive_paths, "own");
  assert.match(both.notes.sensitive_paths, /secrets\/ stays/);

  const folded = tightenPolicy(PARENT, { ...OWN, sensitive_paths: ["SECRETS/", "migrations/"] }, ["sensitive_paths"]);
  assert.deepEqual(folded.values.sensitive_paths, ["secrets/", "migrations/"]);
});

test("auto-merge off is stricter than low, and low does not turn a parent's off back on", () => {
  const off = tightenPolicy(PARENT, { ...OWN, auto_merge: "off" }, ["auto_merge"]);
  assert.equal(off.values.auto_merge, "off");
  assert.equal(off.sources.auto_merge, "own");
  assert.equal(off.notes.auto_merge, undefined);

  const parentOff = { ...PARENT, auto_merge: "off" };
  const low = tightenPolicy(parentOff, { ...OWN, auto_merge: "low" }, ["auto_merge"]);
  assert.equal(low.values.auto_merge, "off");
  assert.equal(low.sources.auto_merge, "parent");
  assert.match(low.notes.auto_merge, /low is ignored; the parent keeps merging off/);

  const same = tightenPolicy(PARENT, OWN, ["auto_merge"]);
  assert.equal(same.sources.auto_merge, "parent");
});

test("the source of each value is reported", () => {
  const gate = tightenPolicy(PARENT, {
    ...OWN,
    risk_threshold: 1,
    auto_merge_max_lines: 800,
    sensitive_paths: ["secrets/", "deploy/"],
    auto_merge: "off",
  }, ["risk_threshold", "auto_merge_max_lines", "sensitive_paths", "auto_merge"]);
  assert.deepEqual(gate.sources, {
    risk_threshold: "own",
    auto_merge_max_lines: "parent",
    sensitive_paths: "own",
    auto_merge: "own",
  });
  assert.equal(gate.held, false);
});

test("a child that set none of the four values gets the parent's", () => {
  const gate = tightenPolicy(
    { risk_threshold: 5, auto_merge: "off", auto_merge_max_lines: 50, sensitive_paths: ["deploy/"] },
    OWN,
    [],
  );
  assert.equal(gate.values.risk_threshold, 5);
  assert.equal(gate.values.auto_merge, "off");
  assert.equal(gate.values.auto_merge_max_lines, 50);
  assert.deepEqual(gate.values.sensitive_paths, ["deploy/"]);
  assert.deepEqual(gate.sources, {
    risk_threshold: "parent",
    auto_merge_max_lines: "parent",
    sensitive_paths: "parent",
    auto_merge: "parent",
  });
  assert.deepEqual(gate.notes, {});
});

test("with no parent policy yet, nothing merges, and the other own values stay", () => {
  const gate = tightenPolicy(null, { ...OWN, auto_merge: "low", risk_threshold: 8 }, ["risk_threshold", "auto_merge"]);
  assert.equal(gate.held, true);
  assert.equal(gate.values.auto_merge, "off");
  assert.equal(gate.sources.auto_merge, "parent");
  assert.equal(gate.notes.auto_merge, PARENT_UNREAD);
  assert.equal(gate.values.risk_threshold, 8);
  assert.equal(gate.sources.risk_threshold, "own");
});

test("a parent answer that is not a policy is refused", () => {
  assert.equal(readParentPolicy(null), null);
  assert.equal(readParentPolicy({ risk_threshold: 3, auto_merge: "always", auto_merge_max_lines: 200, sensitive_paths: [] }), null);
  assert.equal(readParentPolicy({ risk_threshold: 11, auto_merge: "low", auto_merge_max_lines: 200, sensitive_paths: [] }), null);
  assert.equal(readParentPolicy({ risk_threshold: 3, auto_merge: "low", auto_merge_max_lines: 0, sensitive_paths: [] }), null);
  assert.equal(readParentPolicy({ risk_threshold: 3, auto_merge: "low", auto_merge_max_lines: 200, sensitive_paths: [""] }), null);
  const ok = readParentPolicy(PARENT);
  assert.equal(ok.risk_threshold, 3);
  assert.notEqual(ok.sensitive_paths, PARENT.sensitive_paths);
});
