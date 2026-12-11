// Filling the agent slots from the tick: what waits, what starts, and what a
// due schedule does when it cannot start yet.

import assert from "node:assert/strict";
import { test } from "node:test";

import { ActionError } from "../core/errors.mjs";
import { WorkerBusy } from "../workers/index.mjs";
import { agentSlots, fillSlots, queueSchedules, waitingWork } from "./slots.mjs";
import { STAGES } from "./stages.mjs";
import { tierFull, workTier } from "./usage.mjs";
import { updateInPlace } from "../core/recipe.mjs";

// Just enough of the factory: `workers` is the worker's own limit, which
// refuses a start past it as the real worker does. Starts are recorded.
function slotFactory(issues, { slots = 4, builds = 4, workers = Infinity, budget = Infinity, schedules = [], refuse = null } = {}) {
  const started = [];
  const logged = [];
  const active = [];
  const factory = {
    config: { maxConcurrent: slots },
    policy: { max_parallel_builds: builds, max_agents: slots },
    store: {
      state: { active },
      saveIssue() {},
      update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
      draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
      getIssue: (id) => issues.find((issue) => issue.id === id),
      transition(issue, to) { issue.state = to; },
    },
    usage: () => ({ state: "open" }),
    log: (line) => logged.push(line),
    budget: () => ({ exhausted: started.length >= budget }),
    laneBusy: () => active.some((entry) => entry.lane),
    refusesSubmitted: () => false,
    waitingFor: (issue) => (issue.after && issues.find((other) => other.id === issue.after)?.state !== "done" ? issue.after : null),
    schedules: () => schedules.map((schedule) => ({ enabled: true, ...schedule, running: active.some((entry) => entry.schedule === schedule.id) })),
    async startStage(stage, issue) {
      if (active.length >= workers) throw new WorkerBusy("worker is at its concurrency limit");
      started.push(`${stage} ${issue.id}`);
      issue.state = STAGES[stage].during;
      active.push({ role: "agent", stage, issue: issue.id, lane: stage === "check" });
    },
    async startIntegrate(members) {
      if (active.length >= workers) throw new WorkerBusy("worker is at its concurrency limit");
      started.push(`integrate ${members.map((issue) => issue.id).join(",")}`);
      for (const issue of members) issue.state = "merging";
      active.push({ role: "agent", stage: "check", batch: members.map((issue) => issue.id), lane: true });
    },
    async runSchedule(schedule) {
      if (refuse) throw refuse;
      if (active.length >= workers) throw new WorkerBusy("worker is at its concurrency limit");
      started.push(`schedule ${schedule.id}`);
      active.push({ role: "agent", schedule: schedule.id });
    },
  };
  return { factory, started, logged, active };
}

const fill = (factory, issues, toIntegrate = null) => fillSlots(factory, issues, { ready: true, toIntegrate }).catch((error) => {
  if (!(error instanceof WorkerBusy)) throw error;
});

test("free slots go round the stages; nothing is kept for triage", async () => {
  const issues = [
    { id: "I-1", state: "ready" }, { id: "I-2", state: "ready" }, { id: "I-3", state: "ready" },
    { id: "I-4", state: "built" }, { id: "I-5", state: "queued" },
  ];
  const { factory, started } = slotFactory(issues, { slots: 4 });
  await fill(factory, issues);
  assert.deepEqual(started, ["triage I-5", "build I-1", "review I-4", "build I-2"]);
  assert.equal(factory.rotation, 2, "the next slot looks at review first");
});

test("a full deep tier holds high-risk builds while quick work starts", async () => {
  const issues = [
    { id: "I-1", state: "ready", safety: 3 }, { id: "I-2", state: "ready", safety: 9 },
    { id: "I-3", state: "queued" }, { id: "I-4", state: "built", safety: 3 },
  ];
  const { factory, started } = slotFactory(issues, { slots: 4 });
  const last = { ok: true, why: "Claude's week is at 88% (limit 85% for deep work)", tiers: { deep: "", quick: "claude:sonnet" } };
  factory.usage = () => ({ state: "open", last });
  factory.tierFull = (tier) => tierFull(factory, tier);
  factory.workTier = (stage, issue) => workTier(factory, stage, issue);
  await fill(factory, issues);
  assert.deepEqual(started.sort(), ["build I-2", "review I-4", "triage I-3"]);
  assert.equal(issues[0].state, "ready");
  assert.match(issues[0].waiting, /^waiting for capacity: no deep agent has room \(Claude's week is at 88%/);
  assert.equal(issues[0].wait_kind, "capacity");
});

test("with only builds waiting, builds take every slot", async () => {
  const issues = Array.from({ length: 6 }, (_, i) => ({ id: `I-${i + 1}`, state: "ready" }));
  const { factory, started } = slotFactory(issues, { slots: 4, builds: 10 });
  await fill(factory, issues);
  assert.equal(started.length, 4);
  assert.ok(started.every((entry) => entry.startsWith("build")));
});

test("an issue waiting for another never counts as waiting for a slot", async () => {
  const issues = [{ id: "I-1", state: "ready" }, { id: "I-2", state: "ready", priority: "high", after: "I-1" }];
  const { factory } = slotFactory(issues, { slots: 1 });
  factory.store.state.active.push({ role: "agent", stage: "build", issue: "I-9" });
  await fill(factory, issues);
  assert.deepEqual(waitingWork(factory, issues, { ready: true, toIntegrate: null }).map((item) => item.issue.id), ["I-1"]);
  assert.equal(issues[1].waiting, "waiting for I-1 (ready)");
  assert.equal(issues[1].wait_kind, "blocked");
  assert.equal(issues[0].wait_kind, "slot");
  assert.deepEqual(waitingWork(factory, issues, { ready: false, toIntegrate: null }), [], "without a check command nothing builds");
});

test("the batch the lane offers takes one slot for Integrate, next to the agent reviews", async () => {
  const issues = [{ id: "I-1", state: "approved" }, { id: "I-2", state: "built" }, { id: "I-3", state: "approved" }];
  const { factory, started } = slotFactory(issues);
  await fill(factory, issues, [issues[0], issues[2]]);
  assert.deepEqual(started, ["review I-2", "integrate I-1,I-3"]);
});

test("a build whose plan names a file an approved patch touches waits; a running build holds nothing", async () => {
  const issues = [
    { id: "I-1", state: "building", plan: "Change `server/a.mjs`." },
    { id: "I-2", state: "ready", plan: "Also edit server/a.mjs and docs/b.md." },
    { id: "I-3", state: "approved", patch: { paths: ["docs/c.md"] } },
    { id: "I-4", state: "ready", plan: "Rewrite `docs/c.md`." },
    { id: "I-5", state: "ready", plan: "Touch README.md and web/x.js." },
  ];
  const { factory, started } = slotFactory(issues);
  factory.store.listIssues = () => issues;
  await fill(factory, issues);
  assert.deepEqual(started, ["build I-2", "build I-5"], "a running build that names the same file does not hold I-2");
  assert.equal(issues[3].waiting, "waiting for I-3, which is approved and not landed yet and changes docs/c.md");
  assert.equal(issues[3].wait_kind, "blocked");
  issues[2].state = "done";
  await fill(factory, issues);
  assert.deepEqual(started, ["build I-2", "build I-5", "build I-4"], "once the approved patch landed, the build starts");
});

test("with every slot taken, the issue next in line keeps the waiting note", async () => {
  const issues = [{ id: "I-1", state: "queued" }, { id: "I-2", state: "ready" }];
  const { factory, started, active } = slotFactory(issues, { slots: 1 });
  active.push({ role: "agent", stage: "build", issue: "I-9" });
  await fill(factory, issues);
  assert.deepEqual(started, []);
  assert.equal(issues[0].waiting, "waiting for an agent slot: 1 of 1 in use by I-9");
  assert.equal(issues[0].wait_kind, "slot");
  assert.equal(issues[1].waiting, "waiting for an agent slot: 1 of 1 in use by I-9");
  assert.equal(issues[1].wait_kind, "slot");
});

test("a due schedule stays queued when the worker is busy, and leaves once it started", async () => {
  const schedules = [{ id: "audit", def: "security_audit" }];
  const { factory, started, active } = slotFactory([], { slots: 2, workers: 0, schedules });
  queueSchedules(factory, factory.schedules());
  await fill(factory, []);
  assert.deepEqual(started, []);
  assert.deepEqual([...factory.dueSchedules.keys()], ["audit"], "kept for the next tick, not until its cron matches again");

  const free = slotFactory([], { slots: 2, schedules });
  free.factory.dueSchedules = factory.dueSchedules;
  await fill(free.factory, []);
  assert.deepEqual(free.started, ["schedule audit"]);
  assert.equal(free.factory.dueSchedules.size, 0);
  assert.equal(active.length, 0);
});

test("a schedule refused for another reason is logged once and tried again next tick", async () => {
  const schedules = [{ id: "audit", def: "security_audit" }];
  const { factory, started, logged } = slotFactory([], { schedules, refuse: new ActionError("the agent worker is down") });
  queueSchedules(factory, factory.schedules());
  await fill(factory, []);
  await fill(factory, []);
  assert.deepEqual(started, []);
  assert.deepEqual(logged, ["schedule audit: the agent worker is down"]);
  assert.equal(factory.dueSchedules.size, 1);
  factory.schedules = () => [];
  await fill(factory, []);
  assert.equal(factory.dueSchedules.size, 0, "a schedule removed or turned off leaves the queue");
});

test("the daily budget stops the starts", async () => {
  const issues = [{ id: "I-1", state: "queued" }, { id: "I-2", state: "queued" }];
  const { factory, started } = slotFactory(issues, { budget: 1 });
  await fill(factory, issues);
  assert.deepEqual(started, ["triage I-1"]);
  assert.equal(issues[1].waiting, "waiting for capacity: budget");
  assert.equal(issues[1].wait_kind, "capacity");
});

test("Settings gets the split, the override and the max_parallel_builds warning", () => {
  const { factory } = slotFactory([], { slots: 4, builds: 6 });
  assert.deepEqual(agentSlots(factory), {
    max: 4, saved: 4, note: "",
    text: "4 agents, shared by priority, then stage in turn, then age",
    builds_warning: "Above the 4 agents: at most 4 build at once",
  });
  factory.config = { maxConcurrent: 2, maxAgentsFromEnv: true };
  factory.policy.max_parallel_builds = 1;
  const env = agentSlots(factory);
  assert.equal(env.note, "Set by FACTORY_MAX_CONCURRENT=2; the saved 4 is not used");
  assert.equal(env.builds_warning, "");
  factory.config = { maxConcurrent: 4, maxAgentsFromEnv: false };
  factory.policy.max_agents = 6;
  assert.equal(agentSlots(factory).note, "Changes to 6 after a restart");
});

test("an issue that cannot start is passed over: the next in line starts in the same tick, and the failing one waits its pause", async () => {
  const issues = [{ id: "I-1", state: "ready" }, { id: "I-2", state: "ready" }];
  const { factory, started, logged } = slotFactory(issues, { slots: 4 });
  const startStage = factory.startStage;
  factory.startStage = async (stage, issue) => {
    if (issue.id === "I-1") throw new Error("the plan file for I-1 is missing");
    return startStage(stage, issue);
  };
  await fill(factory, issues);
  assert.deepEqual(started, ["build I-2"]);
  assert.match(logged.join("\n"), /could not start build of I-1: the plan file for I-1 is missing; the next issue in line goes first/);
  started.length = 0;
  await fill(factory, issues);
  assert.deepEqual(started, [], "I-1 is not tried again on the next tick");
  assert.equal(issues[0].state, "ready");
});

test("an error every issue fails to start with is thrown once the slots are tried, as a tick error", async () => {
  const issues = [{ id: "I-1", state: "ready" }, { id: "I-2", state: "queued" }];
  const { factory } = slotFactory(issues, { slots: 4 });
  factory.startStage = async () => {
    throw new Error("the agent worker answered 500");
  };
  await assert.rejects(fill(factory, issues), /could not start work: the agent worker answered 500/);
});
