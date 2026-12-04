import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ActionError } from "../core/errors.mjs";
import { Store } from "../ledger/index.mjs";
import { Factory } from "./index.mjs";

// A real ledger in a scratch folder, and a worker that records cancels and
// answers one run.
function setup(t, result = null) {
  const dir = mkdtempSync(join(tmpdir(), "factory-dependents-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  store.state.active = []; // the ledger's default state array is shared between stores
  const cancelled = [];
  const worker = {
    cancel: async (runId) => cancelled.push(runId),
    getRun: async (runId) => ({ run_id: runId, status: "succeeded", result_text: JSON.stringify(result) }),
  };
  const factory = new Factory({ config: {}, store, workers: { byRun: () => worker } });
  const issue = (title, fields = {}) => store.createIssue({ title, state: "ready", ...fields });
  return { store, factory, cancelled, issue };
}

test("rejecting sends each dependent back to triage with the reason and clears after", async (t) => {
  const { factory, issue } = setup(t);
  const a = await issue("Launch workers through ssh");
  const b = await issue("Keep runs on the remote host", { after: a.id });
  await factory.act(a.id, "reject", { text: "we keep Docker only" });
  assert.equal(a.state, "rejected");
  assert.equal(b.state, "queued");
  assert.equal(b.after, "");
  const note = `${a.id}, which this issue waited for, was rejected: we keep Docker only`;
  assert.deepEqual(b.thread.map((entry) => [entry.by, entry.kind, entry.text]), [["human", "dependency closed", note]]);
  assert.deepEqual(b.history.at(-1), { ...b.history.at(-1), from: "ready", to: "queued", by: "human", note });
});

test("a dependent marked reject is rejected with the reason", async (t) => {
  const { factory, issue } = setup(t);
  const a = await issue("A");
  const b = await issue("B", { after: a.id, state: "plan_review" });
  await factory.act(a.id, "reject", { text: "not needed", dependents: { [b.id]: "reject" } });
  assert.equal(b.state, "rejected");
  assert.equal(b.thread.at(-1).text, `Rejected with ${a.id}: not needed`);
  assert.equal(b.history.at(-1).note, `rejected with ${a.id}`);
});

test("a chain lists every open dependent once, nearest first, and stops at closed issues", async (t) => {
  const { factory, issue } = setup(t);
  const a = await issue("A");
  const b = await issue("B", { after: a.id });
  const c = await issue("C", { after: b.id });
  const done = await issue("D", { after: a.id, state: "done" });
  await issue("E", { after: done.id });
  // A cycle ends the walk instead of looping.
  const loop = await issue("F", { after: c.id });
  await factory.store.update(c, (draft) => Object.assign(draft, { after: loop.id }));
  await issue("G", { after: loop.id });
  assert.deepEqual(factory.dependentsOf(a.id).map((other) => other.id), [b.id]);
  await factory.store.update(c, (draft) => Object.assign(draft, { after: b.id }));
  assert.deepEqual(factory.dependentsOf(a.id).map((other) => other.title), ["B", "C", "F", "G"]);
});

test("each dependent down a chain gets its own choice, applied once", async (t) => {
  const { factory, issue } = setup(t);
  const a = await issue("A");
  const b = await issue("B", { after: a.id });
  const c = await issue("C", { after: b.id });
  await factory.act(a.id, "reject", { text: "", dependents: { [b.id]: "reject" } });
  assert.equal(b.state, "rejected");
  assert.equal(b.thread.at(-1).text, `Rejected with ${a.id}`);
  assert.equal(c.state, "queued");
  assert.equal(c.thread.at(-1).text, `${a.id}, which this issue waited for, was rejected`);
  assert.equal(c.history.filter((entry) => entry.to === "queued").length, 1);
});

async function building(store, issue, a) {
  const b = await issue("B", { after: a.id, state: "building" });
  await store.update(b, (draft) => draft.runs.push({ run_id: "run-1", def: "build", status: "running" }));
  const entry = { issue: b.id, run_id: "run-1", stage: "build", def: "build" };
  await store.addActive(entry);
  return { b, entry };
}

test("the factory's own release leaves a dependent that already has a run going", async (t) => {
  const { store, factory, cancelled, issue } = setup(t);
  const a = await issue("A", { state: "done" });
  const { b, entry } = await building(store, issue, a);
  // The Undo issue that takes it out landed.
  const undo = await issue("Undo A", { state: "done", undoes: a.id });
  await store.update(undo, (draft) => Object.assign(draft, { commit: "abc123" }));
  await factory.afterLanding(undo);
  assert.equal(a.state, "reverted");
  assert.deepEqual(cancelled, []);
  assert.equal(b.runs[0].status, "running");
  assert.deepEqual(store.state.active, [entry]);
  assert.equal(b.state, "building");
  assert.equal(entry.cancelled_by, undefined);
});

test("a person's reject still cancels a dependent with a run in flight, naming the caller", async (t) => {
  const { store, factory, cancelled, issue } = setup(t);
  const a = await issue("A");
  const { b } = await building(store, issue, a);
  const lines = [];
  factory.log = (line) => lines.push(line);
  await factory.act(a.id, "reject", { text: "no" });
  assert.deepEqual(cancelled, ["run-1"]);
  assert.equal(b.runs[0].status, "cancelled");
  assert.equal(store.state.active.length, 0);
  assert.equal(b.state, "queued");
  assert.equal(b.after, "");
  assert.equal(lines.filter((line) => line.startsWith("cancel:")).length, 1);
  assert.match(lines.find((line) => line.startsWith("cancel:")), /^cancel: human cancelled build run run-1 of I-\d+: .*chose triage/);
});

test("the dependents map: a missing entry goes to triage, a stranger or a bad choice is refused before anything changes", async (t) => {
  const { factory, issue } = setup(t);
  const a = await issue("A");
  const b = await issue("B", { after: a.id });
  const c = await issue("C", { after: a.id });
  const other = await issue("Other");
  await assert.rejects(() => factory.act(a.id, "reject", { dependents: { [other.id]: "reject" } }), (error) => error instanceof ActionError && error.message === `${other.id} does not wait for ${a.id}`);
  await assert.rejects(() => factory.act(a.id, "reject", { dependents: { [b.id]: "later" } }), /must be "triage" or "reject"/);
  await assert.rejects(() => factory.act(a.id, "reject", { dependents: [b.id] }), /must be an object/);
  assert.deepEqual([a.state, b.state, c.state], ["ready", "ready", "ready"]);
  await factory.act(a.id, "reject", { dependents: { [c.id]: "reject" } });
  assert.deepEqual([a.state, b.state, c.state], ["rejected", "queued", "rejected"]);
});

test("a rejection with no dependents is just a rejection", async (t) => {
  const { factory, issue } = setup(t);
  const a = await issue("A");
  await factory.act(a.id, "reject", { text: "no" });
  assert.equal(a.state, "rejected");
  assert.deepEqual(a.thread.map((entry) => entry.text), ["no"]);
  assert.deepEqual(a.history.at(-1).note, "rejected");
});

test("a request triage declines sends its dependents back to triage", async (t) => {
  const { store, factory, issue } = setup(t, { status: "declined", reason: "a duplicate of I-0001", question: "", form: "", tasks: [] });
  const a = await issue("A", { state: "triaging" });
  const b = await issue("B", { after: a.id, state: "plan_review" });
  const entry = { issue: a.id, run_id: "run-2", stage: "triage" };
  await store.addActive(entry);
  await factory.settle(entry);
  assert.equal(a.state, "rejected");
  assert.equal(b.state, "queued");
  assert.equal(b.history.at(-1).note, `${a.id}, which this issue waited for, was declined at triage`);
  assert.match(factory.triageContext(b), new RegExp(`Factory \\(dependency closed\\): ${a.id}, which this issue waited for`));
});

test("a request triage folds into another issue sends its dependents back to triage", async (t) => {
  const { store, factory, issue } = setup(t);
  const a = await issue("A", { state: "triaging" });
  const target = await issue("Target", { after: a.id });
  const b = await issue("B", { after: a.id });
  factory.config.policy = { risk_threshold: 3 };
  const tasks = [{ title: "Target and A", plan: "Do both.", existing: target.id, risk: 2 }, { title: "The rest", plan: "Do the rest.", risk: 2 }];
  factory.workers.byRun().getRun = async (runId) => ({ run_id: runId, status: "succeeded", result_text: JSON.stringify({ status: "split", reason: "", question: "", form: "", tasks }) });
  const entry = { issue: a.id, run_id: "run-3", stage: "triage" };
  await store.addActive(entry);
  await factory.settle(entry);
  assert.equal(a.state, "split");
  assert.equal(b.state, "queued");
  assert.equal(b.history.at(-1).note, `${a.id}, which this issue waited for, was split into ${a.children.join(", ")}`);
  // The issue the request was folded into was planned again, with its own `after`: it keeps that plan.
  assert.deepEqual([target.state, target.after], ["ready", ""]);
});
