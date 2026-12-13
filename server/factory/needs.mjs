// Issues waiting for a human on a factory below this one, and the one write
// the parent may make there: an issue action. The child's token is used on
// the call and then dropped. It is never put in the answer, the Activity
// note, or a log. needs.mjs is the only writer; descendants.mjs stays read-only.

import { assertParentActionFields } from "../core/action-fields.mjs";
import { HttpError } from "../core/errors.mjs";
import { MAX_DEPTH } from "./factories.mjs";
import { descendants, readChild } from "./descendants.mjs";
import { allChildren, isSelf, request, scrub, tokenOf } from "./remote.mjs";

// The same four states the floor calls "needs you" (HUMAN_STATES).
const WAITING = ["needs_info", "plan_review", "review", "attention"];
// The only actions a parent may post. Anything else stays a 405.
const ACTIONS = ["approve", "approve_plan", "revise_plan", "request_changes", "answer", "comment", "reject"];
const VERB = {
  approve: "approved",
  approve_plan: "approved the plan of",
  revise_plan: "sent the plan back for",
  request_changes: "requested changes on",
  answer: "answered",
  comment: "commented on",
  reject: "rejected",
};
const ID = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const KEY = /^[A-Za-z0-9][\w.~-]{0,199}$/;
const READ_ONLY = "child factory data is read-only";

const segmentsOf = (path) => path.split("/").flatMap((id, index) => (index ? ["children", id] : [id]));

function card(issue) {
  if (!issue || typeof issue !== "object") return null;
  const id = String(issue.id ?? "");
  if (!KEY.test(id) || !WAITING.includes(issue.state)) return null;
  return {
    id,
    title: String(issue.title ?? "").slice(0, 200),
    state: issue.state,
    summary: String(issue.summary ?? "").slice(0, 300),
    priority: String(issue.priority ?? "").slice(0, 40),
    error: String(issue.error ?? "").split("\n")[0].slice(0, 200),
    updated_at: String(issue.updated_at ?? "").slice(0, 40),
  };
}

// [child, "issues", id, "action"] or [child, "children", grand, ..., "issues", id, "action"].
function actionTarget(segments) {
  if (segments.at(-1) !== "action" || segments.at(-3) !== "issues") return null;
  const issueId = segments.at(-2);
  if (!KEY.test(String(issueId ?? ""))) return null;
  const ids = segments.slice(0, -3);
  if (ids.length % 2 === 0) return null;
  const path = [];
  for (let index = 0; index < ids.length; index += 1) {
    if (index % 2 === 1) {
      if (ids[index] !== "children") return null;
      continue;
    }
    if (!ID.test(ids[index])) return null;
    path.push(ids[index]);
  }
  if (!path.length || path.length > MAX_DEPTH) return null;
  return { issueId, path: path.join("/") };
}

function passedStatus(error) {
  if (error.status === 400 || error.status === 404 || error.status === 409 || error.status === 405) return error.status;
  return 502;
}

// One row per factory below that has something waiting, plus every factory
// that did not answer. A quiet reachable factory is left out, so a failure
// is not an empty list.
export async function waitingIssues(factory) {
  const { children } = await descendants(factory);
  const rows = await Promise.all(children.map(async (child) => {
    const row = {
      path: String(child.path ?? ""),
      id: String(child.id ?? ""),
      name: String(child.name ?? "").slice(0, 120),
      reachable: child.reachable !== false,
      error: String(child.error ?? "").slice(0, 300),
    };
    if (!row.reachable) return row;
    try {
      const data = await readChild(factory, [...segmentsOf(row.path), "issues"]);
      const issues = (Array.isArray(data?.issues) ? data.issues : []).map(card).filter(Boolean);
      return issues.length ? { ...row, issues } : null;
    } catch (error) {
      return { ...row, reachable: false, error: String(error.message ?? "").slice(0, 300) };
    }
  }));
  return { children: rows.filter(Boolean) };
}

// Posts one allowed issue action. `via: "parent"` marks a hop that is only
// forwarding, so Activity is written once here and once on the factory that
// holds the issue. The answer is the id and the state, nothing else.
export async function actOnChild(factory, segments, body = {}, by = "human") {
  const target = actionTarget(segments);
  const action = typeof body?.action === "string" ? body.action : "";
  if (!target || !ACTIONS.includes(action)) throw new HttpError(405, READ_ONLY);
  // Refuse a field this hop will not forward, before calling the child.
  assertParentActionFields(body);
  const [id, ...rest] = segments;
  const child = allChildren(factory).find((entry) => entry.id === id);
  if (!child || isSelf(factory, child.url)) throw new HttpError(404, `no child "${id}" here: a factory reads only the factories below it`);
  const text = typeof body.text === "string" ? body.text : "";
  const plan = typeof body.plan === "string" ? body.plan : undefined;
  const forwarded = { action, via: "parent", ...(text ? { text } : {}), ...(plan !== undefined ? { plan } : {}) };
  const childPath = rest[0] === "issues"
    ? `/issues/${encodeURIComponent(target.issueId)}/action`
    : `/${rest.map(encodeURIComponent).join("/")}`;
  let data;
  try {
    data = await request(factory, child, "POST", childPath, forwarded);
  } catch (error) {
    throw new HttpError(passedStatus(error), error.message);
  }
  if (body?.via !== "parent") {
    const token = tokenOf(factory, child);
    const note = scrub(`${VERB[action]} ${target.issueId} on child ${target.path}`, token);
    await factory.store.logDispatch({ at: new Date().toISOString(), kind: "child", by, note });
  }
  return { id: String(data?.id ?? target.issueId), state: String(data?.state ?? "") };
}
