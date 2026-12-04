// The scheduler: what starts and why each other issue waits, rule by rule,
// then properties over seeded random states.

import assert from "node:assert/strict";
import { test } from "node:test";

import { checkSplitOrder } from "./after-links.mjs";
import { afterRefusal, schedule } from "./scheduler.mjs";
import { WaitGraph } from "./schedule/graph.mjs";
import { noteWaitReasons } from "./waiting.mjs";
import { updateInPlace } from "../core/recipe.mjs";

const issue = (id, state, extra = {}) => ({ id, state, ...extra });
const world = (issues, extra = {}) => ({
  issues, active: [], workers: { agent: true, host: true }, capacity: { allowed: true }, budget: { left: Infinity }, setup: true, ...extra,
});
const policy = (extra = {}) => ({ slots: 4, builds: 4, rotation: 0, ...extra });
const ids = (result) => result.starts.map((item) => item.issue ?? item.schedule);

// One row per rule: the issues, extras, and what starts and waits.
const TABLE = [
  ["a ready issue after an open one waits for it", [issue("I-1", "ready"), issue("I-2", "ready", { after: "I-1" })], {}, ["I-1"], { "I-2": { kind: "blocked", on: "I-1", reason: "waiting for I-1 (ready)" } }],
  ["a done dependency holds nothing", [issue("I-1", "done"), issue("I-2", "ready", { after: "I-1" })], {}, ["I-2"], {}],
  ["a closed dependency is not a wait here (a person decides)", [issue("I-1", "rejected"), issue("I-2", "ready", { after: "I-1" })], {}, ["I-2"], {}],
  ["an approved submitted patch waits for its after", [issue("I-1", "building"), issue("I-2", "approved", { type: "patch", after: "I-1" })], {}, [], { "I-2": { kind: "blocked", on: "I-1", reason: "waiting for I-1 (building)" } }],
  ["a build whose plan names a file an approved patch changes waits", [issue("I-1", "approved", { patch: { paths: ["server/a.mjs"] } }), issue("I-2", "ready", { plan: "Edit `server/a.mjs`." })], {}, [], { "I-2": { kind: "blocked", on: "I-1", reason: "waiting for I-1, which is approved and not landed yet and changes server/a.mjs" } }],
  ["a running build holds nothing", [issue("I-1", "building", { plan: "Edit `server/a.mjs`." }), issue("I-2", "ready", { plan: "Edit `server/a.mjs`." })], {}, ["I-2"], {}],
  ["a part for a child waits for the part before it", [issue("I-1", "delegated", { child: "web" }), issue("I-2", "ready", { child: "web", after: "I-1" })], {}, [], { "I-2": { kind: "blocked", on: "I-1", reason: "waiting for I-1 (delegated)" } }],
  ["a sync that stopped holds approved patches", [issue("I-1", "approved")], { syncHeld: "Merging and landing wait." }, [], { "I-1": { kind: "lane", on: "", reason: "Merging and landing wait." } }],
  ["paused holds everything", [issue("I-1", "ready"), issue("I-2", "queued")], { paused: true }, [], { "I-1": { kind: "capacity", reason: "waiting for capacity: paused" }, "I-2": { kind: "capacity", reason: "waiting for capacity: paused" } }],
  ["an update in progress holds starts", [issue("I-1", "queued")], { updating: true }, [], { "I-1": { kind: "capacity", reason: "waiting for capacity: an update is in progress" } }],
  ["the daily budget holds starts", [issue("I-1", "built")], { budget: { left: 0 } }, [], { "I-1": { kind: "capacity", reason: "waiting for capacity: budget" } }],
  ["a holding gate names why", [issue("I-1", "queued")], { capacity: { allowed: false, holding: true, why: "Claude is at 93% (limit 90%)" } }, [], { "I-1": { kind: "capacity", reason: "waiting for capacity: Claude at 93%" } }],
  ["a full tier holds its work, quick work goes on", [issue("I-1", "ready"), issue("I-2", "queued")], { full: { "I-1": "no deep agent has room" } }, ["I-2"], { "I-1": { kind: "capacity", reason: "waiting for capacity: no deep agent has room" } }],
  ["an agent worker that is down starts nothing", [issue("I-1", "ready")], { workers: { agent: false, host: true } }, [], {}],
  ["no check command: nothing builds", [issue("I-1", "ready"), issue("I-2", "queued")], { setup: false }, ["I-2"], {}],
  ["the workflows note is kept", [issue("I-1", "ready", { waiting: "waiting for the workflows to have the build def" })], {}, ["I-1"], { "I-1": { kind: "", reason: "waiting for the workflows to have the build def" } }],
];

for (const [name, issues, extra, starts, waits] of TABLE) {
  test(`rule: ${name}`, () => {
    const result = schedule(world(issues, extra), policy(), 0);
    assert.deepEqual(ids(result), starts);
    assert.deepEqual(Object.keys(result.waits).sort(), Object.keys(waits).sort());
    for (const [id, want] of Object.entries(waits)) {
      for (const [key, value] of Object.entries(want)) assert.equal(result.waits[id][key], value, `${id}.${key}`);
    }
    assert.equal(result.cycle, null);
  });
}

test("slots: only the free slots start, and the rest wait for a slot naming who holds them", () => {
  const issues = [issue("I-1", "ready"), issue("I-2", "ready"), issue("I-3", "ready")];
  const result = schedule(world(issues, { active: [{ role: "agent", stage: "build", issue: "I-9" }] }), policy({ slots: 3 }), 0);
  assert.deepEqual(ids(result), ["I-1", "I-2"]);
  assert.equal(result.waits["I-3"].kind, "slot");
  assert.equal(result.waits["I-3"].reason, "waiting for an agent slot: 3 of 3 in use by I-9, I-1, I-2");
});

test("lane: approved patches wait for the issue that holds the lane", () => {
  const result = schedule(world([issue("I-2", "approved")], { active: [{ role: "agent", stage: "check", issue: "I-1", lane: true }] }), policy(), 0);
  assert.deepEqual(result.waits["I-2"], { kind: "lane", reason: "waiting for the lane: I-1 is integrating", on: "I-1" });
});

test("lane: sync, undo and file-save holders are named, with their start time", () => {
  const at = new Date(2026, 0, 5, 8, 12).toISOString();
  const reason = (entry) => schedule(world([issue("I-2", "approved")], { active: [{ role: "agent", lane: true, started_at: at, ...entry }] }), policy(), 0).waits["I-2"];
  assert.deepEqual(reason({ def: "sync" }), { kind: "lane", reason: "waiting for the lane: the factory is taking your new commits (sync), since 08:12", on: "" });
  assert.deepEqual(reason({ def: "undo", issue: "I-0042" }), { kind: "lane", reason: "waiting for the lane: undoing I-0042, since 08:12", on: "I-0042" });
  assert.equal(reason({ def: "save_files" }).reason, "waiting for the lane: saving files from the UI, since 08:12");
  assert.equal(reason({ def: "save_files", started_at: "" }).reason, "waiting for the lane: saving files from the UI");
});

test("the batch Integrate takes starts once; the other approved patches wait for the lane", () => {
  const issues = [issue("I-1", "approved"), issue("I-2", "approved"), issue("I-3", "approved")];
  const result = schedule(world(issues, { integrate: ["I-1", "I-2"] }), policy(), 0);
  assert.deepEqual(result.starts.map((item) => item.batch), [["I-1", "I-2"]]);
  assert.deepEqual(result.waits["I-3"], { kind: "lane", reason: "waiting for the lane: a batch of 2 is being integrated", on: "I-1" });
  assert.equal(result.waits["I-1"], undefined);
});

test("priority first, then stage in turn, then age", () => {
  const issues = [issue("I-1", "ready"), issue("I-2", "queued", { priority: "high" }), issue("I-3", "ready", { priority: "high" })];
  assert.deepEqual(ids(schedule(world(issues), policy(), 0)), ["I-2", "I-3", "I-1"]);
});

test("the build limit holds builds, not other stages", () => {
  const issues = [issue("I-1", "ready"), issue("I-2", "ready"), issue("I-3", "queued")];
  assert.deepEqual(ids(schedule(world(issues), policy({ builds: 1 }), 0)), ["I-3", "I-1"]);
});

test("pure: the input is not changed and the same input gives the same output", () => {
  const issues = [issue("I-1", "approved", { patch: { paths: ["a/b.mjs"] } }), issue("I-2", "ready", { plan: "`a/b.mjs`", after: "I-3" }), issue("I-3", "queued")];
  const state = world(issues, { active: [{ role: "agent", stage: "build", issue: "I-9" }] });
  const before = JSON.stringify(state);
  const first = schedule(state, policy(), 5);
  assert.equal(JSON.stringify(state), before);
  assert.deepEqual(schedule(state, policy(), 5), first);
});

// The 2026-11-29 12:36-12:48 stall: an approved patch with after: X, and X
// ready with a plan that names a file the patch touches.
test("an approved patch after X, X's plan naming its file: X starts and the patch waits for X", () => {
  const patch = issue("I-0428", "approved", { type: "patch", after: "I-0419", patch: { paths: ["web/styles.css"] } });
  const target = issue("I-0419", "ready", { plan: "Change the notices in `web/styles.css`." });
  for (const issues of [[patch, target], [target, patch]]) {
    const result = schedule(world(issues), policy(), 0);
    assert.deepEqual(ids(result), ["I-0419"]);
    assert.deepEqual(result.waits, { "I-0428": { kind: "blocked", reason: "waiting for I-0419 (ready)", on: "I-0419", rule: "after" } });
    assert.equal(result.cycle, null);
  }
});

test("without that after, the overlap holds the build behind the patch", () => {
  const issues = [issue("I-0428", "approved", { type: "patch", patch: { paths: ["web/styles.css"] } }), issue("I-0419", "ready", { plan: "Edit `web/styles.css`." })];
  assert.equal(schedule(world(issues), policy(), 0).waits["I-0419"].on, "I-0428");
});

test("an overlap behind a patch that waits through a chain is not a hold either", () => {
  const issues = [
    issue("I-1", "approved", { type: "patch", after: "I-2", patch: { paths: ["a/x.mjs"] } }),
    issue("I-2", "ready", { after: "I-3" }),
    issue("I-3", "ready", { plan: "Edit `a/x.mjs`." }),
  ];
  const result = schedule(world(issues), policy(), 0);
  assert.deepEqual(ids(result), ["I-3"]);
  assert.equal(result.waits["I-1"].on, "I-2");
});

test("after is refused with one sentence, directly and through a chain", () => {
  const issues = [issue("I-0428", "approved", { type: "patch", after: "I-0419" }), issue("I-0419", "ready")];
  assert.equal(afterRefusal(issues, "I-0419", "I-0428"), "I-0419 cannot wait for I-0428: I-0428 already waits for I-0419");
  assert.equal(afterRefusal(issues, "I-0428", "I-0419"), "");
  const chain = [issue("I-1", "ready", { after: "I-2" }), issue("I-2", "ready", { after: "I-3" }), issue("I-3", "ready")];
  assert.equal(afterRefusal(chain, "I-3", "I-1"), "I-3 cannot wait for I-1: I-1 already waits for I-3, through I-2");
  assert.equal(afterRefusal(chain, "I-1", "I-1"), "I-1 cannot wait for itself");
});

test("a split whose order closes a cycle is rejected with the sentence", () => {
  const factory = { store: { listIssues: () => [] }, dependency: (id) => id };
  const part = (after) => ({ after, existing: "" });
  assert.throws(() => checkSplitOrder(factory, [part("2"), part("1")]), /part 2 cannot wait for part 1: part 1 already waits for part 2/);
  assert.throws(() => checkSplitOrder(factory, [part("1")]), /cannot wait for itself/);
  assert.doesNotThrow(() => checkSplitOrder(factory, [part(""), part("1"), part("2")]));
  const open = { store: { listIssues: () => [issue("I-5", "ready", { after: "I-7" }), issue("I-7", "ready")] }, dependency: (id) => id };
  assert.throws(() => checkSplitOrder(open, [{ existing: "I-7", after: "I-5" }]), /I-7 cannot wait for I-5: I-5 already waits for I-7/);
});

// Seeded random states.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const STATES = ["queued", "ready", "built", "approved", "building", "merging", "done", "plan_review", "needs_info"];
const FILES = ["a/x.mjs", "a/y.mjs", "b/z.mjs"];
const PRIORITIES = ["", "high", "low"];

function randomState(next, size) {
  const pick = (list) => list[Math.floor(next() * list.length)];
  const issues = Array.from({ length: size }, (_, index) => {
    const state = pick(STATES);
    const extra = { priority: pick(PRIORITIES) };
    if (next() < 0.4) extra.plan = `Edit \`${pick(FILES)}\` and \`${pick(FILES)}\`.`;
    if (["approved", "merging"].includes(state)) extra.patch = { paths: [pick(FILES)] };
    if (state === "approved" && next() < 0.5) extra.type = "patch";
    return issue(`I-${index + 1}`, state, extra);
  });
  const active = next() < 0.5 ? [{ role: "agent", stage: "check", issue: pick(issues).id, lane: true }] : [];
  return world(issues, { active, budget: { left: next() < 0.2 ? 1 : Infinity } });
}

// Adds `after` the way the factory may: through the refusal.
function addAfter(state, waiter, target) {
  const refusal = afterRefusal(state.issues, waiter, target);
  if (!refusal) state.issues.find((item) => item.id === waiter).after = target;
  return refusal;
}

const RANK = ["very high", "high", "medium", "low", "lowest"];
const rank = (state, id) => RANK.indexOf(state.issues.find((item) => item.id === id)?.priority || "medium");

test("property: no cycle forms from any sequence of after, overlap, lane and split order", () => {
  for (let seed = 1; seed <= 400; seed += 1) {
    const next = rng(seed);
    const size = 3 + Math.floor(next() * 6);
    const state = randomState(next, size);
    for (let step = 0; step < 12; step += 1) {
      const waiter = `I-${1 + Math.floor(next() * size)}`;
      const target = `I-${1 + Math.floor(next() * size)}`;
      const refusal = addAfter(state, waiter, target);
      if (refusal) assert.match(refusal, /^I-\d+ cannot wait for (itself|I-\d+: I-\d+ already waits for I-\d+)/);
      const result = schedule(state, policy({ slots: 1 + Math.floor(next() * 4) }), 0);
      assert.equal(result.cycle, null, `seed ${seed} step ${step}`);
      const graph = new WaitGraph(state.issues);
      assert.equal(graph.cycle(), null, `the stored after links are acyclic (seed ${seed})`);
      for (const [id, wait] of Object.entries(result.waits)) assert.notEqual(wait.on, id, `${id} waits on itself (seed ${seed})`);
    }
    const parts = Array.from({ length: 2 + Math.floor(next() * 3) }, () => ({ existing: "", after: next() < 0.6 ? String(1 + Math.floor(next() * 4)) : "" }));
    const factory = { store: { listIssues: () => state.issues }, dependency: (id) => (state.issues.some((item) => item.id === id) ? id : "") };
    try {
      checkSplitOrder(factory, parts);
    } catch (error) {
      assert.match(error.message, /cannot wait for/);
    }
  }
});

test("property: starts stay within the slots, the limits and the budget, in priority order", () => {
  for (let seed = 1000; seed < 1400; seed += 1) {
    const next = rng(seed);
    const state = randomState(next, 3 + Math.floor(next() * 7));
    state.active.push(...Array.from({ length: Math.floor(next() * 3) }, (_, index) => ({ role: "agent", stage: "build", issue: `I-9${index}` })));
    const limits = policy({ slots: 1 + Math.floor(next() * 5), builds: 1 + Math.floor(next() * 3) });
    const result = schedule(state, limits, 0);
    const running = state.active.filter((entry) => entry.role === "agent");
    assert.ok(running.length + result.starts.length <= Math.max(limits.slots, running.length), `slots (seed ${seed})`);
    const builds = result.starts.filter((item) => item.stage === "build").length + running.filter((entry) => entry.stage === "build").length;
    assert.ok(builds <= Math.max(limits.builds, running.filter((entry) => entry.stage === "build").length), `builds (seed ${seed})`);
    assert.ok(result.starts.length <= state.budget.left, `budget (seed ${seed})`);
    assert.ok(result.starts.filter((item) => item.stage === "check").length <= 1, "one Integrate");
    const priorities = result.starts.filter((item) => item.issue).map((item) => rank(state, item.issue));
    assert.deepEqual(priorities, [...priorities].sort((a, b) => a - b), `priority order (seed ${seed})`);
    assert.deepEqual(schedule(state, limits, 0), result, "same input, same output");
    // Every start that has a wait of its own is a bug: it starts or it waits.
    for (const item of result.starts) assert.equal(result.waits[item.issue], undefined);
  }
});

test("property: with room for all, every ready issue whose waits are satisfied starts", () => {
  for (let seed = 2000; seed < 2300; seed += 1) {
    const next = rng(seed);
    const state = randomState(next, 3 + Math.floor(next() * 6));
    state.active = [];
    state.budget = { left: Infinity };
    const result = schedule(state, { slots: 100, builds: 100, rotation: 0 }, 0);
    for (const item of state.issues.filter((entry) => ["ready", "queued", "built"].includes(entry.state))) {
      const started = result.starts.some((start) => start.issue === item.id);
      assert.equal(started, !result.waits[item.id], `${item.id} either starts or waits (seed ${seed})`);
    }
  }
});

// The guard at the tick.
function guardFactory(issues) {
  const logged = [];
  return {
    logged,
    config: { maxConcurrent: 4 },
    store: {
      state: { active: [] },
      listIssues: () => issues,
      getIssue: (id) => issues.find((item) => item.id === id),
      saveIssue() {},
      update(ref, recipe, options) { return updateInPlace((id) => this.getIssue(id), ref, recipe, options); },
    },
    log: (line) => logged.push(line),
    budget: () => ({ exhausted: false }),
    usage: () => ({ state: "open" }),
    laneBusy: () => false,
  };
}

test("the tick guard logs one line naming a cycle and shows one warning, once", async () => {
  const issues = [issue("I-1", "ready", { after: "I-2" }), issue("I-2", "ready", { after: "I-1" })];
  const factory = guardFactory(issues);
  await noteWaitReasons(factory, issues);
  await noteWaitReasons(factory, issues);
  await noteWaitReasons(factory, issues);
  assert.equal(factory.logged.length, 1);
  assert.match(factory.logged[0], /WAIT CYCLE: I-1 waits for I-2 waits for I-1/);
  assert.match(factory.waitCycle, /^I-1, I-2 wait for each other/);
  issues[1].after = "";
  await noteWaitReasons(factory, issues);
  assert.equal(factory.waitCycle, "", "the notice goes when the cycle is gone");
  assert.equal(factory.logged.length, 1);
});
