// What must stay true while factories fail, restart and conflict. Pure: the
// harness reads the world into a snapshot (see run.mjs) and these functions
// only look at it, so a test can hand them a broken world.
//
// snapshot = {
//   final,        true after the drain: the end-only invariants apply too
//   filed:        [{ factory, key, id }], the issues the harness filed
//   factories:    [{ name, reads: [{ issues: [{ id, title, state }], inFlight: [{ issue, lane }] }] }]
//                 two reads a moment apart, so a stage that is just starting
//                 is not taken for an orphan
//   markers:      { origin: [lines], <factory>: [lines] }, the "chaos-" lines in
//                 the origin's tree and in each factory's clone
//   integrated:   { <factory>: true } when the clone's head is in the origin
//   independent:  [{ key, sha, reachable }], the commits pushed to the origin directly
//   originSteps:  [{ from, to, forward }], each move of the origin's main
//   samples:      [{ factory, building, agents, maxAgents, lane, maxParallel, used, limit }]
//   closed:       [{ factory, id, state }], each issue the harness has seen closed
//   logs:         { <factory>: [lines] }, at the end: the factory log's lines
//                 that match LOG_PROBLEM
//   conflicts:    { <factory>: n }, at the end: lines that report a write
//                 refused because its issue changed (counted, not a failure)
// }

import { ACTIVE_STATES, HUMAN_STATES } from "../server/ledger/index.mjs";

// The states an issue does not leave on its own (CLOSED_STATES in server/factory/intake.mjs).
export const TERMINAL_STATES = ["done", "reverted", "rejected", "split"];

// What the factory logs when its code is wrong, rather than the world: a
// ledger write nobody awaited or one made outside the store (the chaos run's
// factories refuse both), an error nothing caught, and the errors a slip in
// JavaScript throws. A failed write after the database dropped is the world.
export const LOG_PROBLEM = /is not awaited|changed outside the store|uncaught|unhandled|\b(TypeError|ReferenceError|SyntaxError|RangeError)\b/i;
export const CONFLICT_LINE = /changed since it was read|changed: it is \w+ now/;

const latest = (factory) => factory.reads.at(-1);
const countOf = (lines, line) => (lines ?? []).filter((entry) => entry === line).length;

function kept(snapshot) {
  const problems = [];
  for (const issue of snapshot.filed) {
    const factory = snapshot.factories.find((entry) => entry.name === issue.factory);
    const read = factory && latest(factory);
    if (!read) problems.push(`${issue.factory} could not be read, so ${issue.key} is unaccounted for`);
    else if (!read.issues.some((entry) => entry.id === issue.id)) problems.push(`${issue.factory} lost ${issue.id} (${issue.key})`);
  }
  return problems;
}

function owned(snapshot) {
  const problems = [];
  for (const factory of snapshot.factories) {
    if (factory.reads.length === 0) continue;
    const orphans = factory.reads.map((read) => new Map(read.issues
      .filter((issue) => ACTIVE_STATES.includes(issue.state) && !read.inFlight.some((entry) => entry.issue === issue.id))
      .map((issue) => [issue.id, issue.state])));
    for (const [id, state] of orphans[0]) {
      if (orphans.every((found) => found.get(id) === state)) problems.push(`${factory.name} ${id} is ${state} with no run in flight`);
    }
  }
  return problems;
}

function once(snapshot) {
  const problems = [];
  for (const [where, lines] of Object.entries(snapshot.markers)) {
    for (const line of new Set(lines)) {
      const count = countOf(lines, line);
      if (count > 1) problems.push(`"${line}" is ${count} times in ${where === "origin" ? "the origin" : `${where}'s clone`}`);
    }
  }
  return problems;
}

function landed(snapshot) {
  const problems = [];
  for (const issue of snapshot.filed) {
    const factory = snapshot.factories.find((entry) => entry.name === issue.factory);
    const state = factory && latest(factory)?.issues.find((entry) => entry.id === issue.id)?.state;
    const line = `chaos-patch ${issue.key}`;
    const inOrigin = countOf(snapshot.markers.origin, line) > 0;
    if (state === "done") {
      if (countOf(snapshot.markers[issue.factory], line) === 0) problems.push(`${issue.factory} ${issue.id} is done but its patch is not in the clone`);
      else if (snapshot.integrated[issue.factory] && !inOrigin) problems.push(`${issue.factory} ${issue.id} is done and pushed but its patch is not in the origin`);
    } else if (inOrigin && state) {
      problems.push(`${issue.factory} ${issue.id} is in the origin but the ledger says ${state}`);
    }
  }
  return problems;
}

function independent(snapshot) {
  const problems = [];
  for (const commit of snapshot.independent) {
    if (!commit.reachable) problems.push(`${commit.key} (${commit.sha.slice(0, 8)}) is no longer in the origin's history`);
    else if (countOf(snapshot.markers.origin, `chaos-commit ${commit.key}`) === 0) problems.push(`${commit.key} was undone: its line is gone from the origin`);
  }
  return problems;
}

function forward(snapshot) {
  return snapshot.originSteps.filter((step) => !step.forward).map((step) => `main moved from ${step.from.slice(0, 8)} to ${step.to.slice(0, 8)}, not a fast-forward`);
}

// Nothing the factory does on its own reopens a closed issue, and the
// stand-in human never reopens one; a closed issue seen open again was
// brought back by a write that raced the one that closed it.
function closed(snapshot) {
  const problems = [];
  for (const entry of snapshot.closed ?? []) {
    const factory = snapshot.factories.find((item) => item.name === entry.factory);
    const now = factory && latest(factory)?.issues.find((issue) => issue.id === entry.id)?.state;
    if (now && !TERMINAL_STATES.includes(now)) problems.push(`${entry.factory} ${entry.id} was ${entry.state} and is ${now} again`);
  }
  return problems;
}

function logged(snapshot) {
  return Object.entries(snapshot.logs ?? {}).flatMap(([name, lines]) => lines.map((line) => `${name}: ${line.trim().slice(0, 200)}`));
}

function settled(snapshot) {
  const problems = [];
  for (const factory of snapshot.factories) {
    const read = latest(factory);
    if (!read) {
      problems.push(`${factory.name} could not be read`);
      continue;
    }
    for (const issue of read.issues) {
      if (!TERMINAL_STATES.includes(issue.state) && !HUMAN_STATES.includes(issue.state)) problems.push(`${factory.name} ${issue.id} is still ${issue.state}`);
    }
  }
  return problems;
}

function limits(snapshot) {
  const problems = [];
  for (const sample of snapshot.samples) {
    if (sample.building > sample.maxParallel) problems.push(`${sample.factory} built ${sample.building} at once (limit ${sample.maxParallel})`);
    if (sample.agents > sample.maxAgents) problems.push(`${sample.factory} ran ${sample.agents} agent runs at once (limit ${sample.maxAgents})`);
    if (sample.lane > 1) problems.push(`${sample.factory} had ${sample.lane} runs in its lane at once`);
    if (sample.writers > 1) problems.push(`${sample.factory} had ${sample.writers} runs writing to its clone at once`);
    if (sample.used > sample.limit) problems.push(`${sample.factory} used ${sample.used} agent runs (budget ${sample.limit})`);
  }
  return [...new Set(problems)];
}

// `final`: checked only at the end, after the drain.
export const INVARIANTS = [
  { id: "kept", title: "no issue is lost", check: kept },
  { id: "owned", title: "no issue is running without a live owner", check: owned },
  { id: "once", title: "no patch or commit is applied twice", check: once },
  { id: "landed", title: "every landed patch is in its clone and, once pushed, in the origin", check: landed, final: true },
  { id: "independent", title: "no independent commit is lost", check: independent },
  { id: "forward", title: "the origin's main only fast-forwards", check: forward },
  { id: "settled", title: "every issue ends done, closed or waiting for a human", check: settled, final: true },
  { id: "limits", title: "budget and concurrency limits hold", check: limits },
  { id: "closed", title: "a closed issue stays closed", check: closed },
  { id: "logged", title: "no factory logged a floating write, a write outside the store or an uncaught error", check: logged, final: true },
];

export function checkInvariants(snapshot, invariants = INVARIANTS) {
  return invariants
    .filter((invariant) => snapshot.final || !invariant.final)
    .map((invariant) => {
      const problems = invariant.check(snapshot);
      return { id: invariant.id, title: invariant.title, ok: problems.length === 0, problems };
    });
}

export const failed = (results) => results.filter((result) => !result.ok);

// Lines for the console: one per invariant, the first problems under it.
export function formatResults(results, shown = 5) {
  const lines = [];
  for (const result of results) {
    lines.push(`  ${result.ok ? "PASS" : "FAIL"} ${result.title}`);
    for (const problem of result.problems.slice(0, shown)) lines.push(`       ${problem}`);
    if (result.problems.length > shown) lines.push(`       … and ${result.problems.length - shown} more`);
  }
  return lines;
}

export const exitCode = (results) => (failed(results).length ? 1 : 0);
