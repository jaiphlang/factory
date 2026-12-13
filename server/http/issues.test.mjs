import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Store } from "../ledger/index.mjs";
import { act } from "../factory/actions.mjs";
import { commitMessage } from "../factory/commit-message.mjs";
import { mergeDecision } from "../factory/gates.mjs";
import { shownKeyChanges } from "../factory/integrate-settle.mjs";
import { issueCard, issueRoutes } from "./issues.mjs";

test("the issue payload carries a waiting reason and its kind", async () => {
  const card = issueCard(
    { id: "I-1", title: "Ready", state: "ready" },
    { kind: "blocked", text: "waiting for I-0187 (ready)" },
  );
  assert.equal(card.waiting, "waiting for I-0187 (ready)");
  assert.equal(card.wait_kind, "blocked");
  assert.equal(issueCard({ id: "I-2", title: "Queued", state: "queued" }).waiting, undefined);
  const issues = [{ id: "I-1", title: "Ready", state: "ready" }];
  const { value } = await issueRoutes(
    { store: { listIssues: () => issues }, factory: { waitReason: () => ({ kind: "slot", text: "waiting for an agent slot: 1 of 1 in use by I-9" }) } },
    { method: "GET", head: "issues", send: (_code, body) => ({ value: body }) },
  );
  assert.equal(value.issues[0].waiting, "waiting for an agent slot: 1 of 1 in use by I-9");
  assert.equal(value.issues[0].wait_kind, "slot");
});

test("a delegated card names the child and shows a network error", () => {
  const card = issueCard({
    id: "I-0001", title: "Add a button", state: "delegated", source: "human",
    delegated: { child: "web", issue: "I-0009", state: "building", error: "cannot reach child \"web\" at http://child.test\nmore" },
  });
  assert.deepEqual(card.delegated, { child: "web", issue: "I-0009", state: "building" });
  assert.equal(card.error, "cannot reach child \"web\" at http://child.test");
  assert.equal(JSON.stringify(card).includes("more"), false);
});

test("list and detail payloads have no severity", async () => {
  const issue = {
    id: "I-1", title: "Finding", state: "queued", severity: "high", history: [], thread: [], runs: [],
  };
  assert.equal("severity" in issueCard(issue), false);
  const { value } = await issueRoutes(
    { store: { getIssue: () => issue, readPatch: () => null, listIssues: () => [issue] }, runs: { keyForRunId: () => null }, factory: { waitReason: () => null, dependentsOf: () => [], shownKeyChanges: (issue) => issue.key_changes ?? null, baseBranch: "main" } },
    { method: "GET", head: "issues", id: "I-1", send: (_code, body) => ({ value: body }) },
  );
  assert.equal("severity" in value, false);
});

test("a new issue takes the priority chosen in the form, medium when none, and refuses an unknown one", async () => {
  const made = [];
  const store = { createIssue: (fields) => { made.push(fields); return { id: "I-0001", ...fields }; } };
  const call = (body) => issueRoutes({ store }, { method: "POST", head: "issues", body, send: (code, value) => ({ code, value }) });
  assert.equal((await call({ body: "Fix it", priority: "high" })).code, 201);
  assert.equal((await call({ body: "Fix it", priority: "very high" })).code, 201);
  assert.equal((await call({ body: "Fix it", priority: "lowest" })).code, 201);
  await call({ body: "Fix it" });
  assert.deepEqual(made.map((fields) => fields.priority), ["high", "very high", "lowest", ""]);
  await assert.rejects(() => call({ body: "Fix it", priority: "urgent" }), /priority must be one of very high, high, medium, low, lowest/);
  assert.equal(issueCard({ id: "I-1", priority: "low" }).priority, "low");
});

test("a new issue takes suggested_safety 1-10 or null, stores it, and refuses anything else", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-suggested-safety-"));
  try {
    const store = new Store(dir);
    const call = (body) => issueRoutes({ store }, { method: "POST", head: "issues", body, send: (code, value) => ({ code, value }) });
    const made = await call({ body: "Fix it", suggested_safety: 4 });
    assert.equal(made.code, 201);
    assert.equal(made.value.suggested_safety, 4);
    assert.equal(store.getIssue(made.value.id).suggested_safety, 4);
    const again = new Store(dir);
    assert.equal(again.getIssue(made.value.id).suggested_safety, 4);
    assert.equal((await call({ body: "Fix it", suggested_safety: 10 })).value.suggested_safety, 10);
    assert.equal((await call({ body: "Fix it", suggested_safety: 1 })).value.suggested_safety, 1);
    assert.equal((await call({ body: "Fix it", suggested_safety: null })).value.suggested_safety, "");
    assert.equal((await call({ body: "Fix it" })).value.suggested_safety, "");
    for (const bad of [0, 11, 4.5, "7", "high", true, []]) {
      await assert.rejects(() => call({ body: "Fix it", suggested_safety: bad }), /suggested_safety must be an integer from 1 to 10/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a client from before safety sends suggested_risk; it is read as 11 minus it, and suggested_safety wins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-suggested-risk-"));
  try {
    const store = new Store(dir);
    const call = (body) => issueRoutes({ store }, { method: "POST", head: "issues", body, send: (code, value) => ({ code, value }) });
    assert.equal((await call({ body: "Fix it", suggested_risk: 3 })).value.suggested_safety, 8);
    assert.equal((await call({ body: "Fix it", suggested_risk: 3, suggested_safety: 2 })).value.suggested_safety, 2);
    assert.equal((await call({ body: "Fix it", suggested_risk: null })).value.suggested_safety, "");
    await assert.rejects(() => call({ body: "Fix it", suggested_risk: 11 }), /suggested_risk must be an integer from 1 to 10/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an API issue can carry an audit source, and no other source adds or removes a gate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-audit-source-"));
  try {
    const store = new Store(dir);
    const call = (body) => issueRoutes({ store }, { method: "POST", head: "issues", body, send: (code, value) => ({ code, value }) });
    const audit = await call({ title: "Finding", body: "Fix it", source: "audit:security_audit" });
    assert.equal(audit.code, 201);
    assert.equal(audit.value.source, "audit:security_audit");
    const decision = mergeDecision(
      { policy: { min_safety: 8, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: [] } },
      { ...audit.value, type: "change", safety: 10, external: null, untrusted: "", audited: "", review: { status: "approve" }, patch: { check: "passed" } },
      { lines: 4, paths: ["src/a.js"] },
    );
    assert.equal(decision.auto, false);
    assert.match(decision.reasons.join(" "), /filed by the security_audit audit/);
    assert.equal((await call({ body: "Fix it", source: "api" })).value.source, "api");
    assert.equal((await call({ body: "Fix it", source: "human" })).value.source, "human");
    for (const source of ["init", "factory", "audit:", "audit:has space", "audit:security_audit\nmore"]) {
      assert.equal((await call({ body: "Fix it", source })).value.source, "human", source);
    }
    const planted = await call({ body: "Fix it", source: "api", untrusted: "I-0009", audited: "" });
    assert.equal(planted.value.untrusted, "");
    assert.equal(planted.value.audited, "");
    assert.equal(planted.value.source, "api");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a split issue lists its parts predecessor first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-chain-order-"));
  try {
    const store = new Store(dir);
    const parent = await store.createIssue({ title: "Span", body: "both" });
    const later = await store.createIssue({ title: "Client", body: "c", parent: parent.id, child: "web" });
    const earlier = await store.createIssue({ title: "API", body: "a", parent: parent.id, child: "api" });
    await store.update(later, (draft) => {
      draft.after = earlier.id;
    });
    await store.update(parent, (draft) => {
      draft.state = "split";
      draft.children = [later.id, earlier.id];
    });
    const { value } = await issueRoutes(
      { store, runs: { keyForRunId: () => null }, factory: { waitReason: () => null, dependentsOf: () => [], shownKeyChanges: (issue) => issue.key_changes ?? null, baseBranch: "main" } },
      { method: "GET", head: "issues", id: parent.id, send: (_code, body) => ({ value: body }) },
    );
    assert.deepEqual(value.related.children.map((issue) => issue.id), [earlier.id, later.id]);
    assert.equal(value.related.children[1].after, earlier.id);
    assert.equal(value.related.children[0].child, "api");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a new issue from the UI or the API starts waiting for triage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-issues-"));
  try {
    const store = new Store(dir);
    for (const source of ["human", "api"]) {
      const { code, value } = await issueRoutes({ store }, { method: "POST", head: "issues", body: { body: "Fix it", source }, send: (code, value) => ({ code, value }) });
      assert.equal(code, 201);
      assert.equal(value.state, "queued");
      assert.equal(value.history[0].to, "queued");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a shipped issue carries { commit, at } in the list and on its page; an unshipped one has no field", async () => {
  const issues = [
    { id: "I-1", title: "Shipped", state: "done", commit: "c1", history: [], thread: [], runs: [] },
    { id: "I-2", title: "Landed", state: "done", commit: "c2", history: [], thread: [], runs: [] },
  ];
  const mark = { commit: "s1", at: "2026-11-26T11:42:00.000Z" };
  const factory = { shippedMarks: (list) => new Map(list.some((issue) => issue.commit === "c1") ? [["c1", mark]] : []), dependentsOf: () => [], shownKeyChanges: (issue) => issue.key_changes ?? null, baseBranch: "main" };
  const store = { listIssues: () => issues, getIssue: (id) => issues.find((issue) => issue.id === id), readPatch: () => null };
  const runs = { keyForRunId: () => "" };
  const call = (id) => issueRoutes({ store, factory, runs }, { method: "GET", head: "issues", id, send: (_code, body) => body });
  const list = await call();
  assert.deepEqual(list.issues[0].shipped, mark);
  assert.equal("shipped" in list.issues[1], false);
  assert.deepEqual((await call("I-1")).shipped, mark);
  assert.equal("shipped" in (await call("I-2")), false);
});

test("an issue lists the issues that wait for it, and reject passes the dependents map on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-issues-"));
  try {
    const store = new Store(dir);
    const a = await store.createIssue({ title: "A" });
    const b = await store.createIssue({ title: "B", after: a.id });
    const acted = [];
    const factory = {
      baseBranch: "main",
      dependentsOf: (id) => store.listIssues().filter((other) => other.after === id),
      shownKeyChanges: (issue) => issue.key_changes ?? null,
      act: async (...args) => acted.push(args),
    };
    const call = (method, sub, body = {}) => issueRoutes({ store, factory, runs: {} }, { method, head: "issues", id: a.id, sub, body, send: (code, value) => ({ code, value }) });
    const { value } = await call("GET", "");
    assert.deepEqual(value.dependents, [{ id: b.id, title: "B", state: "queued" }]);
    const body = { action: "reject", text: "no", dependents: { [b.id]: "reject" } };
    await call("POST", "action", body);
    // The route also records who acted (by), since parent attribution landed.
    assert.deepEqual(acted, [[a.id, "reject", { ...body, by: "human" }]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the issue payload shows key changes within the line limits, also a list stored before them", async () => {
  const issue = {
    id: "I-1", title: "Old", state: "done", history: [], thread: [], runs: [],
    key_changes: { cited: [], kept: [{ path: "t.test.mjs", start: 1, end: 206, note: "whole test" }, { path: "a.mjs", start: 40, end: 50, note: "core" }], dropped: 1 },
  };
  const factory = { waitReason: () => null, dependentsOf: () => [], baseBranch: "main" };
  factory.shownKeyChanges = (one) => shownKeyChanges(factory, one);
  const { value } = await issueRoutes(
    { store: { getIssue: () => issue, readPatch: () => null, listIssues: () => [issue] }, runs: { keyForRunId: () => null }, factory },
    { method: "GET", head: "issues", id: "I-1", send: (_code, body) => ({ value: body }) },
  );
  assert.deepEqual(value.key_changes.kept.map((item) => item.note), ["core"]);
  assert.equal(value.key_changes.dropped, 2);
  assert.equal(issue.key_changes.kept.length, 2, "the stored list is left as it is");
});

test("the issue list takes every wait from one allWaits call, also when filtered", async () => {
  const issues = [
    { id: "I-2", title: "B", state: "queued", external: { type: "github" } },
    { id: "I-1", title: "A", state: "ready" },
  ];
  let calls = 0;
  const factory = {
    allWaits: () => { calls += 1; return { "I-2": { kind: "blocked", text: "waiting for I-1 (ready)" } }; },
    waitReason: () => { throw new Error("per-issue scheduler run"); },
  };
  const { value } = await issueRoutes(
    { store: { listIssues: () => issues }, factory },
    { method: "GET", head: "issues", url: new URL("http://x/api/issues?external=github"), send: (_code, body) => ({ value: body }) },
  );
  assert.equal(calls, 1);
  assert.deepEqual(value.issues.map((issue) => issue.waiting), ["waiting for I-1 (ready)"]);
});

test("an unknown action field is 400 naming the field, and the issue is unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-issues-"));
  try {
    const store = new Store(dir);
    const issue = await store.createIssue({ title: "A" });
    await store.update(issue, (draft, op) => {
      draft.patch = { id: "p1", check: "passed" };
      op.transition("review", "factory", "ready");
    });
    const factory = {
      baseBranch: "main",
      store,
      act: (...args) => act(factory, ...args),
    };
    await assert.rejects(
      () => issueRoutes({ store, factory, runs: {} }, {
        method: "POST", head: "issues", id: issue.id, sub: "action",
        body: { action: "approve", note: "must not land" },
        send: (code, value) => ({ code, value }),
      }),
      (error) => error.status === 400 && /approve does not take note; use text for a note/.test(error.message) && !error.message.includes("must not land"),
    );
    const refused = store.getIssue(issue.id);
    assert.equal(refused.state, "review");
    assert.equal(refused.thread.length, 0);
    const { code, value } = await issueRoutes({ store, factory, runs: {} }, {
      method: "POST", head: "issues", id: issue.id, sub: "action",
      body: { action: "approve", text: "ship it" },
      send: (code, value) => ({ code, value }),
    });
    assert.equal(code, 200);
    assert.equal(value.state, "approved");
    assert.equal(value.thread.at(-1).text, "ship it");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("via parent is honoured only from the factory token or an open factory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-issues-"));
  try {
    const store = new Store(dir);
    const factory = {
      baseBranch: "main",
      store,
      act: (...args) => act(factory, ...args),
    };
    // Approves a fresh issue in review the way the route does, and returns the stored issue.
    const approve = async (principal) => {
      const issue = await store.createIssue({ title: "A" });
      await store.update(issue, (draft, op) => {
        draft.patch = { id: "p1" };
        op.transition("review", "factory", "ready");
      });
      const { code } = await issueRoutes({ store, factory, runs: {} }, { method: "POST", head: "issues", id: issue.id, sub: "action", body: { action: "approve", via: "parent" }, send: (code) => ({ code }), by: "alice", principal });
      assert.equal(code, 200);
      return store.getIssue(issue.id);
    };
    const by = (issue) => issue.history.findLast((entry) => entry.to === "approved").by;
    for (const principal of [{ kind: "session", login: "alice" }, { kind: "api", login: "alice" }, undefined]) {
      const issue = await approve(principal);
      assert.equal(by(issue), "alice");
      assert.match(commitMessage({ store }, issue), /\nApproved-by: alice\n?/);
    }
    for (const principal of [{ kind: "token" }, { kind: "open" }]) {
      const issue = await approve(principal);
      assert.equal(by(issue), "parent");
      assert.match(commitMessage({ store }, issue), /\nApproved-by: parent factory\n?/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
