// Delegation: this factory hands an issue to a child factory over the
// child's HTTP API and follows the child's issue until it ends. When the
// child is done, the issue comes back to a human here for review.
//
// A child's token stays in the control plane. It is never logged, never
// returned by the API, and never passed to a worker.

import { ActionError } from "../core/errors.mjs";
import { clip } from "../core/text.mjs";
import { validateChildren } from "../workspace/index.mjs";

// The inbox: the states an issue can be delegated from.
export const DELEGABLE = ["proposed", "queued", "needs_info"];
// Child states that end the delegation without a result.
const FAILED = ["rejected", "attention", "reverted", "split"];
const TIMEOUT_MS = 10000;

const failure = (message, status = 0) => Object.assign(new Error(message), { status });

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

// Children from factory.json, then the ones added on the Settings page.
function allChildren(factory) {
  return [
    ...factory.config.children.map((child) => ({ ...child, source: "config" })),
    ...(factory.store.state.children ?? []).map((child) => ({ ...child, source: "settings" })),
  ];
}

function tokenOf(factory, child) {
  return child.token_env ? factory.config.env[child.token_env] ?? "" : child.token ?? "";
}

// True when the address is this factory's own API.
function isSelf(factory, href) {
  const url = new URL(href);
  const { host, port, publicHosts } = factory.config;
  if (publicHosts.includes(url.host)) return true;
  // Node's hostname for an IPv6 address may or may not keep the brackets.
  const name = url.hostname.replace(/^\[|\]$/g, "");
  const local = ["127.0.0.1", "localhost", "::1", String(host).replace(/^\[|\]$/g, "")].includes(name);
  return local && Number(url.port || (url.protocol === "https:" ? 443 : 80)) === Number(port);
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

export function addChild(factory, entry = {}) {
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
  factory.store.saveState();
  factory.log(`added child factory ${child.id} at ${child.url}`);
}

export function removeChild(factory, id) {
  if (factory.config.children.some((child) => child.id === id)) {
    throw new ActionError(`child "${id}" is set in factory.json; remove it there`);
  }
  const saved = factory.store.state.children ?? [];
  if (!saved.some((child) => child.id === id)) throw new ActionError(`unknown child: ${id}`);
  factory.store.state.children = saved.filter((child) => child.id !== id);
  factory.store.saveState();
  factory.log(`removed child factory ${id}`);
}

// One call to a child's API. A failure carries the HTTP status, or 0 when
// the child could not be reached. No message contains the token.
async function request(factory, child, method, path, body) {
  const token = tokenOf(factory, child);
  let response;
  let text;
  try {
    response = await fetch(`${child.url}/api${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      // A redirect could carry the token somewhere else.
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) {
    throw failure(`cannot reach child "${child.id}" at ${child.url}: ${error.cause?.message ?? error.message}`);
  }
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    // Not JSON: the text is the message.
  }
  if (response.status === 401) {
    throw failure(token ? `child "${child.id}" refused its token; check the token set for it` : `child "${child.id}" needs a token; set one for it`, 401);
  }
  if (!response.ok) throw failure(`child "${child.id}" answered ${response.status}: ${clip(String(data?.error ?? text), 300)}`, response.status);
  return data;
}

// Files the issue on the child and records where it went.
export async function delegate(factory, id, childId) {
  const issue = factory.store.getIssue(id);
  if (!issue) throw new ActionError(`no such issue: ${id}`);
  if (!DELEGABLE.includes(issue.state)) throw new ActionError(`only an issue in the inbox can be delegated; ${id} is ${issue.state}`);
  if (issue.type === "flows") throw new ActionError("a workflow edit changes this factory; it cannot be delegated");
  if (issue.type === "sync") throw new ActionError("a sync conflict is in this factory's clone; it cannot be delegated");
  const child = allChildren(factory).find((entry) => entry.id === childId);
  if (!child) throw new ActionError(`unknown child: ${childId}`);
  if (isSelf(factory, child.url)) throw new ActionError(`child "${child.id}" is this factory; delegate to another one`);

  const from = issue.state;
  const prior = issue.delegated;
  // Claim first, so the tick does not triage the issue while the child answers.
  // The child issue id stays empty until the child answers. `filing` tells the
  // tick this process is still waiting, so it does not recover the claim. A
  // restart has no such mark; the next poll finds the child issue or sends
  // this one back.
  const claim = { child: child.id, issue: "", state: "", error: "" };
  const filingIds = filingOf(factory);
  filingIds.add(issue.id);
  try {
    issue.delegated = claim;
    factory.store.transition(issue, "delegated", "human", `delegating to ${child.id}`);
    let created;
    try {
      const body = `${issue.body}\n\n${markerFor(factory, issue)}`;
      created = await request(factory, child, "POST", "/issues", { title: issue.title, body, source: "api" });
      if (!created?.id) throw failure(`child "${child.id}" did not return an issue id`);
    } catch (error) {
      // Only our claim is undone. A human may have moved the issue.
      // No status, or a 5xx: the child may have filed the issue and the
      // answer was lost. Keep the claim so the next tick can find it.
      // A 4xx refused the filing; send the issue back.
      if (issue.delegated === claim) {
        if (!error.status || error.status >= 500) {
          claim.error = error.message;
          factory.store.saveIssue(issue);
        } else {
          issue.delegated = prior;
          if (issue.state === "delegated") factory.store.transition(issue, from, "factory", `could not delegate to ${child.id}`);
          else factory.store.saveIssue(issue);
        }
      }
      throw new ActionError(error.message);
    }
    const record = { child: child.id, issue: String(created.id), state: String(created.state ?? ""), error: "" };
    issue.delegated = record;
    // The accept succeeded after the claim was sent back to the inbox.
    // Follow the child. Leaving the id on an inbox issue would build it
    // here and never poll the child.
    if (DELEGABLE.includes(issue.state)) {
      factory.store.transition(issue, "delegated", "factory", `delegated to ${child.id} as ${created.id}`);
    }
    factory.store.say(issue, "factory", "delegated", `Delegated to ${child.id} as ${created.id}.`);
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
  const problem = (error) => {
    if (record.error === error) return;
    record.error = error;
    factory.store.saveIssue(issue);
  };
  const child = allChildren(factory).find((entry) => entry.id === record.child);
  if (!child) return problem(`child "${record.child}" is no longer configured`);
  let remote;
  try {
    remote = await request(factory, child, "GET", `/issues/${encodeURIComponent(record.issue)}`);
  } catch (error) {
    return problem(error.message);
  }
  // A human may have acted on the issue while the child answered.
  if (issue.state !== "delegated" || issue.delegated !== record) return;
  const state = String(remote?.state ?? "");
  const where = `${record.issue} on ${child.id}`;
  if (state === "done") {
    record.state = state;
    record.error = "";
    if (remote.summary) issue.summary = String(remote.summary);
    const commit = remote.commit ? ` as commit ${String(remote.commit).slice(0, 12)}` : "";
    const summary = String(remote.review?.summary || remote.summary || "");
    factory.store.say(issue, "factory", "child result", `${where} is done${commit}.${summary ? `\n\n${clip(summary, 4000)}` : ""}`);
    factory.store.transition(issue, "review", "factory", `${where} is done`);
  } else if (FAILED.includes(state)) {
    record.state = state;
    record.error = "";
    const reason = reasonOf(remote);
    issue.form = null;
    issue.question = `${where} is ${state}${reason ? `: ${reason}` : "."}\n\nAnswer to have it triaged here, delegate it again, or reject it.`;
    factory.store.transition(issue, "needs_info", "factory", `${where} is ${state}`);
  } else if (state !== record.state || record.error) {
    record.state = state;
    record.error = "";
    factory.store.saveIssue(issue);
  }
}

function stillDelegated(issue, record) {
  return issue.state === "delegated" && issue.delegated === record;
}

// A problem is kept on the issue and the poll repeats on the next tick.
function keepError(factory, issue, record, error) {
  if (record.error === error) return;
  record.error = error;
  factory.store.saveIssue(issue);
}

// The claim never got a child issue id. Send the issue back to where it was.
function releaseClaim(factory, issue, why) {
  const from = [...issue.history].reverse().find((entry) => entry.to === "delegated")?.from;
  issue.delegated = null;
  factory.store.transition(issue, DELEGABLE.includes(from) ? from : "queued", "factory", why);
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
  for (const card of cards) {
    if (card?.title !== issue.title || !card.id) continue;
    let remote;
    try {
      remote = await request(factory, child, "GET", `/issues/${encodeURIComponent(card.id)}`);
    } catch (error) {
      return keepError(factory, issue, record, error.message);
    }
    if (!String(remote?.body ?? "").includes(marker)) continue;
    if (!stillDelegated(issue, record)) return;
    record.issue = String(remote.id);
    record.state = String(remote.state ?? "");
    record.error = "";
    factory.store.say(issue, "factory", "delegated", `Delegated to ${child.id} as ${remote.id}.`);
    factory.log(`recovered delegation of ${issue.id} to ${child.id} as ${remote.id}`);
    return pollOne(factory, issue);
  }
  if (!stillDelegated(issue, record)) return;
  releaseClaim(factory, issue, `delegation to ${child.id} did not finish; try again`);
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
