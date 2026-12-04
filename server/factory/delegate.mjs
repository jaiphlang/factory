// Delegation: this factory hands an issue to a child factory over the
// child's HTTP API and follows the child's issue until it ends. When the
// child is done, the issue comes back to a human here for review.
//
// A child's token stays in the control plane. It is never logged, never
// returned by the API, and never passed to a worker.

import { ActionError } from "../core/errors.mjs";
import { clip } from "../core/text.mjs";
import { validateChildren } from "../workspace/index.mjs";
import { auditOrigin } from "./audits.mjs";
import { holdsPatch } from "./intake.mjs";
import { allChildren, failure, isSelf, request, tokenOf } from "./remote.mjs";

// The states an issue can be delegated from: waiting for triage or an answer.
export const DELEGABLE = ["queued", "needs_info"];
// Child states that end the delegation without a result.
const FAILED = ["rejected", "attention", "reverted", "split"];

// Issue ids whose child POST is still open in this process. An empty child
// issue id on one of these is the accept in flight, not a claim left by a
// crash: the child may not list the issue yet. A restart drops this map, so
// a leftover claim is recovered on the next tick.
const filing = new WeakMap();

function filingOf(factory) {
  let ids = filing.get(factory);
  if (!ids) filing.set(factory, (ids = new Set()));
  return ids;
}

// Written at the end of the child issue's body, so a poll after a crash can
// find the child issue when this factory died before storing its id.
function markerFor(factory, issue) {
  return `_Delegated by ${factory.config.project} as ${issue.id}._`;
}

// What the child must store. An ordinary issue is filed as "api". An audit
// finding is filed as that audit's source, which can only add the child's
// human gate. The mark is the one `auditOrigin` already uses.
function sourceForChild(factory, issue) {
  const origin = auditOrigin(issue);
  if (!origin) return "api";
  const filed = origin === issue.id ? issue : factory.store.getIssue(origin);
  if (filed && auditOrigin(filed) === filed.id) return String(filed.source);
  return `audit:${origin}`;
}

function markReason(id, childId) {
  return `${id} is an audit finding. ${childId} cannot record that, so the patch could merge there with no human. Build it in this factory`;
}

// The child accepted the filing and then dropped the audit source. Close that
// issue so the finding is not built there. A child that cannot close it is
// still refused: this factory does not follow an unmarked issue.
async function discardUnmarked(factory, child, created) {
  if (!created?.id) return;
  try {
    await request(factory, child, "POST", `/issues/${encodeURIComponent(created.id)}/action`, {
      action: "reject",
      text: "Filed without the audit mark, so it is not built.",
    });
  } catch {
    // The refusal on this issue stands either way.
  }
}

// The children as the API shows them: never the token, only whether one is set.
export function children(factory) {
  return allChildren(factory).map((child) => ({
    id: child.id,
    url: child.url,
    source: child.source,
    token_env: child.token_env ?? "",
    token: tokenOf(factory, child) ? "set" : "",
  }));
}

export async function addChild(factory, entry = {}, by = "human") {
  const saved = factory.store.state.children ?? [];
  const input = { id: String(entry.id ?? "").trim(), url: String(entry.url ?? "").trim(), token: String(entry.token ?? "").trim() };
  let child;
  try {
    child = validateChildren([...factory.config.children, ...saved, input], { allowToken: true }).at(-1);
  } catch (error) {
    throw new ActionError(error.message);
  }
  if (isSelf(factory, child.url)) throw new ActionError(`child "${child.id}" is this factory; add another one`);
  factory.store.state.children = [...saved, { id: child.id, url: child.url, token: child.token }];
  await factory.store.saveState();
  await factory.store.logDispatch({ at: new Date().toISOString(), kind: "child", by, note: `added child ${child.id}` });
  factory.log(`added child factory ${child.id} at ${child.url}`);
}

export async function removeChild(factory, id, by = "human") {
  if (factory.config.children.some((child) => child.id === id)) {
    throw new ActionError(`child "${id}" is set in factory.json; remove it there`);
  }
  const saved = factory.store.state.children ?? [];
  if (!saved.some((child) => child.id === id)) throw new ActionError(`unknown child: ${id}`);
  factory.store.state.children = saved.filter((child) => child.id !== id);
  await factory.store.saveState();
  await factory.store.logDispatch({ at: new Date().toISOString(), kind: "child", by, note: `removed child ${id}` });
  factory.log(`removed child factory ${id}`);
}

// Whether two delegation records are the same delegation. Each claim has its
// own `at`, so a delegation made again to the same child is another one; a
// record from before `at` existed is told apart by its child issue.
export function sameDelegation(a, b) {
  if (!a || !b || a.child !== b.child || (a.at ?? "") !== (b.at ?? "")) return false;
  return !a.issue || !b.issue || a.issue === b.issue;
}

// Files the issue on the child and records where it went.
export async function delegate(factory, id, childId, by = "human") {
  const issue = factory.store.getIssue(id);
  if (!issue) throw new ActionError(`no such issue: ${id}`);
  // A part triage assigned to this child is filed from ready, once the part
  // it waits for has landed (chain.mjs). A human still delegates only from
  // the waiting states.
  const assigned = issue.state === "ready" && issue.child && issue.child === childId;
  if (!DELEGABLE.includes(issue.state) && !assigned) throw new ActionError(`only an issue waiting for triage or an answer can be delegated; ${id} is ${issue.state}`);
  if (holdsPatch(issue)) throw new ActionError(`${id} holds the patch its build made on a guess; answer the question to have it built again here, or reject it`);
  if (issue.type === "flows") throw new ActionError("a workflow edit changes this factory; it cannot be delegated");
  if ((issue.external && !issue.external.trusted) || issue.untrusted) {
    throw new ActionError(`${id} includes text from an author who is not trusted; the child would take it as trusted input. Build it in this factory, where a human reviews the patch`);
  }
  const child = allChildren(factory).find((entry) => entry.id === childId);
  if (!child) throw new ActionError(`unknown child: ${childId}`);
  if (isSelf(factory, child.url)) throw new ActionError(`child "${child.id}" is this factory; delegate to another one`);

  const from = issue.state;
  const prior = issue.delegated;
  // Held after a later part was already filed. Follow that child issue again.
  if (assigned && prior?.issue && prior.child === child.id) {
    await factory.store.update(issue, (draft, op) => op.transition("delegated", "factory", `delegated to ${child.id} as ${prior.issue}`), { expect: { state: from } });
    factory.log(`delegated ${issue.id} to ${child.id} as ${prior.issue}`);
    return issue;
  }
  // Claim first, so the tick does not triage the issue while the child answers.
  // The child issue id stays empty until the child answers. `filing` tells the
  // tick this process is still waiting, so it does not recover the claim. A
  // restart has no such mark; the next poll finds the child issue or sends
  // this one back.
  const claim = { child: child.id, issue: "", state: "", error: "", at: new Date().toISOString() };
  const filingIds = filingOf(factory);
  filingIds.add(issue.id);
  try {
    await factory.store.update(issue, (draft, op) => {
      draft.delegated = { ...claim };
      op.transition("delegated", by, `delegating to ${child.id}`);
    }, { expect: { state: from } });
    let created;
    const source = sourceForChild(factory, issue);
    try {
      const body = `${issue.body}\n\n${markerFor(factory, issue)}`;
      created = await request(factory, child, "POST", "/issues", { title: issue.title, body, source });
      if (!created?.id) throw failure(`child "${child.id}" did not return an issue id`);
      // The child answered, so a missing or rewritten source is a drop, not
      // a lost response. Never file again without the mark.
      if (source !== "api" && created.source !== source) {
        await discardUnmarked(factory, child, created);
        throw failure(markReason(issue.id, child.id), 400);
      }
    } catch (error) {
      // Only our claim is undone. A human may have moved the issue.
      // No status, or a 5xx: the child may have filed the issue and the
      // answer was lost. Keep the claim so the next tick can find it.
      // A 4xx refused the filing; send the issue back. An audit finding
      // whose child rejected or dropped the mark comes back with that reason.
      const auditRefusal = source !== "api" && error.status >= 400 && error.status < 500 && error.status !== 401;
      const message = auditRefusal ? markReason(issue.id, child.id) : error.message;
      if (sameDelegation(issue.delegated, claim)) {
        const ours = { expect: (current) => sameDelegation(current.delegated, claim) };
        if (!error.status || error.status >= 500) {
          await factory.store.update(issue, (draft) => {
            draft.delegated.error = error.message;
          }, ours);
        } else {
          await factory.store.update(issue, (draft, op) => {
            draft.delegated = prior;
            if (draft.state === "delegated") op.transition(from, "factory", auditRefusal ? message : `could not delegate to ${child.id}`);
          }, ours);
        }
      }
      throw new ActionError(message);
    }
    const record = { child: child.id, issue: String(created.id), state: String(created.state ?? ""), error: "", at: claim.at };
    await factory.store.update(issue, (draft, op) => {
      draft.delegated = record;
      // The accept succeeded after the claim was sent back to waiting.
      // Follow the child. Leaving the id on a waiting issue would build it
      // here and never poll the child.
      if (DELEGABLE.includes(draft.state)) op.transition("delegated", "factory", `delegated to ${child.id} as ${created.id}`);
      op.say("factory", "delegated", `Delegated to ${child.id} as ${created.id}.`);
    });
    factory.log(`delegated ${issue.id} to ${child.id} as ${created.id}`);
    return issue;
  } finally {
    filingIds.delete(issue.id);
  }
}

// Why a child issue ended without a result, from what the child shows.
function reasonOf(remote) {
  if (remote.state === "attention") return clip(String(remote.error ?? "").split("\n").slice(0, 6).join("\n"), 1000);
  if (remote.state === "split") return "it was split into other issues there";
  const thread = Array.isArray(remote.thread) ? remote.thread : [];
  return clip(String([...thread].reverse().find((entry) => ["declined", "rejected", "dismissed"].includes(entry.kind))?.text ?? ""), 1000);
}

async function pollOne(factory, issue) {
  const record = issue.delegated;
  // A problem is kept on the issue and the poll repeats on the next tick.
  const problem = (error) => keepError(factory, issue, record, error);
  const child = allChildren(factory).find((entry) => entry.id === record.child);
  if (!child) return problem(`child "${record.child}" is no longer configured`);
  let remote;
  try {
    remote = await request(factory, child, "GET", `/issues/${encodeURIComponent(record.issue)}`);
  } catch (error) {
    return problem(error.message);
  }
  // A human may have acted on the issue while the child answered.
  if (!stillDelegated(issue, record)) return;
  const state = String(remote?.state ?? "");
  const where = `${record.issue} on ${child.id}`;
  const ours = { expect: (current) => stillDelegated(current, record) };
  if (state === "done") {
    const commit = remote.commit ? ` as commit ${String(remote.commit).slice(0, 12)}` : "";
    const summary = String(remote.review?.summary || remote.summary || "");
    await factory.store.update(issue, (draft, op) => {
      draft.delegated.state = state;
      draft.delegated.error = "";
      if (remote.summary) draft.summary = String(remote.summary);
      op.say("factory", "child result", `${where} is done${commit}.${summary ? `\n\n${clip(summary, 4000)}` : ""}`);
      op.transition("review", "factory", `${where} is done`);
    }, ours);
  } else if (FAILED.includes(state)) {
    const reason = reasonOf(remote);
    await factory.store.update(issue, (draft, op) => {
      draft.delegated.state = state;
      draft.delegated.error = "";
      draft.form = null;
      draft.question = `${where} is ${state}${reason ? `: ${reason}` : "."}\n\nAnswer to have it triaged here, delegate it again, or reject it.`;
      op.transition("needs_info", "factory", `${where} is ${state}`);
    }, ours);
  } else if (state !== record.state || record.error) {
    await factory.store.update(issue, (draft) => {
      draft.delegated.state = state;
      draft.delegated.error = "";
    }, ours);
  }
}

function stillDelegated(issue, record) {
  return issue.state === "delegated" && sameDelegation(issue.delegated, record);
}

// A problem is kept on the issue and the poll repeats on the next tick.
async function keepError(factory, issue, record, error) {
  if (record.error === error || !sameDelegation(issue.delegated, record)) return;
  await factory.store.update(issue, (draft) => {
    draft.delegated.error = error;
  });
}

// The claim never got a child issue id. Send the issue back to where it was.
// A chain part is filed from ready; queued would triage a plan already made.
async function releaseClaim(factory, issue, why) {
  const from = [...issue.history].reverse().find((entry) => entry.to === "delegated")?.from;
  const back = from === "ready" && issue.child ? "ready" : DELEGABLE.includes(from) ? from : "queued";
  await factory.store.update(issue, (draft, op) => {
    draft.delegated = null;
    op.transition(back, "factory", why);
  });
}

// The factory died after claiming the issue and before storing the child id.
// Find that issue on the child, or, once the child answers and has none, give up.
async function recoverClaim(factory, issue) {
  const record = issue.delegated;
  if (!record?.child) return releaseClaim(factory, issue, "delegation did not finish; try again");
  const child = allChildren(factory).find((entry) => entry.id === record.child);
  if (!child) return keepError(factory, issue, record, `child "${record.child}" is no longer configured`);
  let listed;
  try {
    listed = await request(factory, child, "GET", "/issues");
  } catch (error) {
    return keepError(factory, issue, record, error.message);
  }
  const cards = listed?.issues;
  if (!Array.isArray(cards)) return keepError(factory, issue, record, `child "${child.id}" did not return its issues; the delegation is unfinished`);
  const marker = markerFor(factory, issue);
  const wanted = sourceForChild(factory, issue);
  let dropped = false;
  for (const card of cards) {
    if (card?.title !== issue.title || !card.id) continue;
    let remote;
    try {
      remote = await request(factory, child, "GET", `/issues/${encodeURIComponent(card.id)}`);
    } catch (error) {
      return keepError(factory, issue, record, error.message);
    }
    if (!String(remote?.body ?? "").includes(marker)) continue;
    // A child that stored the issue and dropped the audit source is not
    // followed. Keep looking in case another card still has the mark.
    if (wanted !== "api" && remote.source !== wanted) {
      dropped = true;
      await discardUnmarked(factory, child, remote);
      if (!stillDelegated(issue, record)) return;
      continue;
    }
    if (!stillDelegated(issue, record)) return;
    await factory.store.update(issue, (draft, op) => {
      draft.delegated.issue = String(remote.id);
      draft.delegated.state = String(remote.state ?? "");
      draft.delegated.error = "";
      op.say("factory", "delegated", `Delegated to ${child.id} as ${remote.id}.`);
    }, { expect: (current) => stillDelegated(current, record) });
    factory.log(`recovered delegation of ${issue.id} to ${child.id} as ${remote.id}`);
    return pollOne(factory, issue);
  }
  if (!stillDelegated(issue, record)) return;
  await releaseClaim(factory, issue, dropped ? markReason(issue.id, child.id) : `delegation to ${child.id} did not finish; try again`);
}

// Follows every delegated issue on its child. Called on each tick, including
// the first tick after a restart. A claim whose accept is still open in this
// process is left alone; an empty child issue id with no accept in flight is
// a claim left by a crash.
export async function pollDelegated(factory, issues = factory.store.listIssues()) {
  const open = filing.get(factory);
  const waiting = issues.filter((issue) => issue.state === "delegated" && !open?.has(issue.id));
  await Promise.all(waiting.map((issue) => (issue.delegated?.issue ? pollOne(factory, issue) : recoverClaim(factory, issue))));
}
