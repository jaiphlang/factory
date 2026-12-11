import assert from "node:assert/strict";
import { test } from "node:test";

import { PARENT_UNREAD, readParentPolicy, tightenPolicy } from "./tighten.mjs";

const PARENT = { min_safety: 8, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: ["secrets/"] };
const OWN = { min_safety: 8, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: ["secrets/"], max_agents: 4 };

test("a looser minimum safety is ignored and a stricter (higher) one applies", () => {
  const looser = tightenPolicy(PARENT, { ...OWN, min_safety: 3 }, ["min_safety"]);
  assert.equal(looser.values.min_safety, 8);
  assert.equal(looser.sources.min_safety, "parent");
  assert.match(looser.notes.min_safety, /3 is below the parent's 8, so 8 applies/);

  const stricter = tightenPolicy(PARENT, { ...OWN, min_safety: 10 }, ["min_safety"]);
  assert.equal(stricter.values.min_safety, 10);
  assert.equal(stricter.sources.min_safety, "own");
  assert.equal(stricter.notes.min_safety, undefined);

  const same = tightenPolicy(PARENT, OWN, ["min_safety"]);
  assert.equal(same.values.min_safety, 8);
  assert.equal(same.sources.min_safety, "parent", "an equal value is not stricter");
});

test("a looser line limit is ignored and a stricter one applies", () => {
  const looser = tightenPolicy(PARENT, { ...OWN, auto_land_max_lines: 800 }, ["auto_land_max_lines"]);
  assert.equal(looser.values.auto_land_max_lines, 200);
  assert.equal(looser.sources.auto_land_max_lines, "parent");
  assert.match(looser.notes.auto_land_max_lines, /800 is above the parent's 200, so 200 applies/);

  const stricter = tightenPolicy(PARENT, { ...OWN, auto_land_max_lines: 50 }, ["auto_land_max_lines"]);
  assert.equal(stricter.values.auto_land_max_lines, 50);
  assert.equal(stricter.sources.auto_land_max_lines, "own");
  assert.equal(stricter.notes.auto_land_max_lines, undefined);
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

test("auto-land off is stricter than low, and low does not turn a parent's off back on", () => {
  const off = tightenPolicy(PARENT, { ...OWN, auto_land: "off" }, ["auto_land"]);
  assert.equal(off.values.auto_land, "off");
  assert.equal(off.sources.auto_land, "own");
  assert.equal(off.notes.auto_land, undefined);

  const parentOff = { ...PARENT, auto_land: "off" };
  const low = tightenPolicy(parentOff, { ...OWN, auto_land: "low" }, ["auto_land"]);
  assert.equal(low.values.auto_land, "off");
  assert.equal(low.sources.auto_land, "parent");
  assert.match(low.notes.auto_land, /low is ignored; the parent keeps merging off/);

  const same = tightenPolicy(PARENT, OWN, ["auto_land"]);
  assert.equal(same.sources.auto_land, "parent");
});

test("the source of each value is reported", () => {
  const gate = tightenPolicy(PARENT, {
    ...OWN,
    min_safety: 10,
    auto_land_max_lines: 800,
    sensitive_paths: ["secrets/", "deploy/"],
    auto_land: "off",
  }, ["min_safety", "auto_land_max_lines", "sensitive_paths", "auto_land"]);
  assert.deepEqual(gate.sources, {
    min_safety: "own",
    auto_land_max_lines: "parent",
    sensitive_paths: "own",
    auto_land: "own",
  });
  assert.equal(gate.held, false);
});

test("a child that set none of the four values gets the parent's", () => {
  const gate = tightenPolicy(
    { min_safety: 6, auto_land: "off", auto_land_max_lines: 50, sensitive_paths: ["deploy/"] },
    OWN,
    [],
  );
  assert.equal(gate.values.min_safety, 6);
  assert.equal(gate.values.auto_land, "off");
  assert.equal(gate.values.auto_land_max_lines, 50);
  assert.deepEqual(gate.values.sensitive_paths, ["deploy/"]);
  assert.deepEqual(gate.sources, {
    min_safety: "parent",
    auto_land_max_lines: "parent",
    sensitive_paths: "parent",
    auto_land: "parent",
  });
  assert.deepEqual(gate.notes, {});
});

test("with no parent policy yet, nothing merges, and the other own values stay", () => {
  const gate = tightenPolicy(null, { ...OWN, auto_land: "low", min_safety: 3 }, ["min_safety", "auto_land"]);
  assert.equal(gate.held, true);
  assert.equal(gate.values.auto_land, "off");
  assert.equal(gate.sources.auto_land, "parent");
  assert.equal(gate.notes.auto_land, PARENT_UNREAD);
  assert.equal(gate.values.min_safety, 3);
  assert.equal(gate.sources.min_safety, "own");
});

test("a parent answer that is not a policy is refused", () => {
  assert.equal(readParentPolicy(null), null);
  assert.equal(readParentPolicy({ min_safety: 8, auto_land: "always", auto_land_max_lines: 200, sensitive_paths: [] }), null);
  assert.equal(readParentPolicy({ min_safety: 0, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: [] }), null);
  assert.equal(readParentPolicy({ min_safety: 8, auto_land: "low", auto_land_max_lines: 0, sensitive_paths: [] }), null);
  assert.equal(readParentPolicy({ min_safety: 8, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: [""] }), null);
  const ok = readParentPolicy(PARENT);
  assert.equal(ok.min_safety, 8);
  assert.notEqual(ok.sensitive_paths, PARENT.sensitive_paths);
  const old = readParentPolicy({ min_safety: 8, auto_merge: "off", auto_merge_max_lines: 40, sensitive_paths: ["secrets/"] });
  assert.deepEqual(old, { min_safety: 8, auto_land: "off", auto_land_max_lines: 40, sensitive_paths: ["secrets/"] });
  const both = readParentPolicy({ min_safety: 8, auto_merge: "off", auto_land: "low", auto_merge_max_lines: 40, auto_land_max_lines: 80, sensitive_paths: [] });
  assert.equal(both.auto_land, "low");
  assert.equal(both.auto_land_max_lines, 80);
  // A parent from before safety still answers risk_threshold: 3 is minimum safety 8.
  assert.equal(readParentPolicy({ risk_threshold: 3, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: [] }).min_safety, 8);
});
