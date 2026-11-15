// Routes for issues: the inbox list, one issue with its history and runs,
// its patch, and the actions a human can take on it.

import { HttpError } from "../core/errors.mjs";
import { ACTIVE_STATES } from "../ledger/index.mjs";

// The short form of an issue used in lists.
export function issueCard(issue) {
  return {
    id: issue.id,
    title: issue.title,
    state: issue.state,
    source: issue.source,
    severity: issue.severity,
    kind: issue.kind,
    risk: issue.risk,
    summary: issue.summary,
    attempts: issue.attempts,
    type: issue.type ?? "change",
    external: issue.external && { type: issue.external.type, id: issue.external.id, url: issue.external.url, trusted: issue.external.trusted },
    patch: issue.patch && {
      files: issue.patch.files,
      insertions: issue.patch.insertions,
      deletions: issue.patch.deletions,
      check: issue.patch.check,
    },
    recommendation: issue.review?.recommendation ?? "",
    error: issue.state === "attention" ? String(issue.error ?? "").split("\n")[0].slice(0, 200) : "",
    created_at: issue.created_at,
    updated_at: issue.updated_at,
  };
}

export async function issueRoutes({ store, factory, runs }, { method, head, id, sub, body, send }) {
  if (head === "issues") {
    if (!id && method === "GET") return send(200, { issues: store.listIssues().map(issueCard) });
    if (!id && method === "POST") {
      if (!String(body.title ?? "").trim()) throw new HttpError(400, "a title is required");
      const issue = store.createIssue({ title: body.title, body: body.body ?? "", source: body.source === "api" ? "api" : "human" });
      return send(201, issue);
    }
    const issue = store.getIssue(id);
    if (!issue) throw new HttpError(404, `no such issue: ${id}`);
    if (!sub && method === "GET") {
      return send(200, {
        ...issue,
        has_patch: store.readPatch(issue.id) !== null,
        base_branch: factory.baseBranch,
        // Each run with what the journal says about it, for the timeline.
        runs: issue.runs.map((run) => {
          const key = runs.keyForRunId(run.run_id);
          return { ...run, key, summary: key ? runs.summarize(key) : null };
        }),
        cancellable: ACTIVE_STATES.includes(issue.state),
      });
    }
    if (sub === "patch" && method === "GET") {
      const patch = store.readPatch(issue.id);
      if (patch === null) throw new HttpError(404, "no patch for this issue yet");
      return send(200, patch);
    }
    if (sub === "action" && method === "POST") {
      if (body.action === "cancel") await factory.cancelIssue(issue.id);
      else if (body.action === "undo") await factory.undo(issue.id);
      else factory.act(issue.id, body.action, body);
      return send(200, store.getIssue(issue.id));
    }
  }
  return false;
}
