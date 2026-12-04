// Integrate: the merge queue. Approved patches wait for it in landing
// order (mergeable). When the lane is free, up to policy.check_batch of them
// go as one batch to the integrate def, which replays them onto the
// clone's head in a scratch clone, resolves a conflict with an agent, runs
// the full tests once, bisects a failing batch, and publishes the landed
// commits as a bundle. Settling (integrate-settle.mjs) fast-forwards the
// clone to them.
//
// A patch that changes the workflows integrates alone: after landing, the
// host validates the workflows and rolls back when they are invalid, and a
// rollback must take nothing else with it. A batch that could not run is
// not tried again on the same head: each patch integrates alone until the
// next landing (batchOff).

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { byPriority } from "../core/priority.mjs";
import { integrationPatch } from "./commit-message.mjs";
import { agentPlan } from "./stages.mjs";

export const INTEGRATE_DEF = "integrate";

// The approved issues Integrate takes, in landing order: by priority, then
// oldest. A submitted patch waits for its `after` here.
export async function mergeable(factory, issues) {
  const taken = [];
  for (const issue of byPriority(issues)) {
    if (issue.state !== "approved" || !issue.patch) continue;
    // A dependency that will never land sends the issue to a person (after-links.mjs).
    if (issue.type === "patch" && (await factory.waitingFor(issue))) continue;
    taken.push(issue);
  }
  return taken;
}

const alone = (factory, issue) => factory.changesWorkflows(issue);

// The batch Integrate takes next, in landing order, or null when nothing
// is approved. Consecutive patches up to check_batch; a workflow change, or
// a head a batch failed to run on, goes alone.
export async function nextBatch(factory, issues) {
  const ready = await mergeable(factory, issues);
  if (ready.length === 0) return null;
  const [first] = ready;
  const size = factory.policy.check_batch ?? 1;
  const single = size < 2 || alone(factory, first) || (factory.batchOff && factory.batchOff === factory.repo.head());
  if (single) return [first];
  const members = [first];
  for (const issue of ready.slice(1)) {
    if (members.length >= size || alone(factory, issue)) break;
    members.push(issue);
  }
  return members;
}

// Writes `text` to the handoff directory as `name` and returns where the
// worker running Integrate reads it.
function handOff(factory, name, text) {
  const dir = factory.config.handoffDir;
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, String(text ?? ""));
  return factory.workers.for(INTEGRATE_DEF).path(file);
}

// The deepest tier and the highest effort any member asked for: recover
// works on the hardest conflict in the batch.
function strongest(members) {
  const tier = members.some((issue) => (issue.tier || "deep") === "deep") ? "deep" : members[0].tier ?? "";
  const efforts = ["low", "medium", "high"];
  const effort = members.map((issue) => issue.effort ?? "").sort((a, b) => efforts.indexOf(b) - efforts.indexOf(a))[0] ?? "";
  return { tier, effort };
}

// Starts Integrate on `members`, in order, onto the clone's head. Each
// patch goes with its commit message (commit-message.mjs) and its plan.
export async function startIntegrate(factory, members) {
  const head = factory.repo.head();
  const ids = members.map((issue) => issue.id);
  const patches = [];
  for (const issue of members) {
    const text = await integrationPatch(factory, issue);
    if (text === null) throw new Error(`${issue.id} has no stored patch`);
    patches.push(handOff(factory, `${issue.id}.integrate.patch`, text));
  }
  const plans = members.map((issue) => handOff(factory, `${issue.id}.plan.md`, agentPlan(factory, issue, INTEGRATE_DEF)));
  const label = members.length > 1 ? `integrate (batch of ${members.length})` : "";
  const args = { ids: ids.join("\n"), patches: patches.join("\n"), plans: plans.join("\n"), base_sha: head, ...strongest(members) };
  const link = {
    stage: "check",
    lane: true,
    batch: ids,
    patches: members.map((issue) => issue.patch.id),
    base_sha: head,
    ...(members.length === 1 ? { issue: ids[0] } : {}),
    ...(label ? { label } : {}),
  };
  const run = await factory.dispatch(INTEGRATE_DEF, args, link);
  const at = new Date().toISOString();
  const note = members.length > 1 ? `starting integrate: a batch of ${members.length} (${ids.join(", ")})` : "starting integrate";
  for (const issue of members) {
    await factory.store.update(issue, (draft) => {
      delete draft.waiting;
      draft.history.push({ at, from: draft.state, to: "merging", by: "factory", note });
      draft.state = "merging";
      draft.runs.push({ run_id: run.run_id, def: INTEGRATE_DEF, started_at: at, status: "running", ...(label ? { label } : {}) });
    });
  }
  return run;
}
