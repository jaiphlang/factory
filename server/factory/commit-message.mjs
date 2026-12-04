// The commit a landed issue becomes: the issue title as subject and
// trailers that keep the people traceable, authored by Jaiph Factory or the
// factory.json setting commit_author. The factory writes this into the
// patch it hands to Integrate, which commits it as it is (docs/contract.md,
// Landed commits).

import { approverName } from "../core/actor.mjs";

export const DEFAULT_AUTHOR = { name: "Jaiph Factory", email: "no-reply@jaiph.org" };

// "Name <email>" as { name, email }, or null when it is not that form.
export function parseAuthor(text) {
  const match = /^\s*([^<>\n]+?)\s*<([^<>\s@]+@[^<>\s]+)>\s*$/.exec(String(text ?? ""));
  return match ? { name: match[1], email: match[2] } : null;
}

// Who asked for the issue: the person, else the channel it came in by.
// There are no person accounts, so the channel it is: inbox (the UI, the
// drop folder, the Flows editor), api, <type>:<author> for an issue filed
// from outside (github:<login> from the GitHub import), audit:<name>, or
// "unknown". A split part asks as its request did.
export function requestedBy(factory, issue, seen = new Set()) {
  if (issue.requested_by) return String(issue.requested_by);
  const external = issue.external;
  if (external?.type && external.author) return `${external.type}:${external.author}`;
  const source = String(issue.source ?? "");
  if (/^audit:[A-Za-z0-9_-]+$/.test(source)) return source;
  if (source === "api") return "api";
  if (["human", "file", "flows"].includes(source)) return "inbox";
  if (issue.parent && !seen.has(issue.parent)) {
    seen.add(issue.id);
    const parent = factory.store.getIssue?.(issue.parent);
    if (parent) return requestedBy(factory, parent, seen);
  }
  return "unknown";
}

// Who approved the patch when a person did: the last move to approved, by
// the signed-in user, a token, "human" or the parent factory's person. Empty
// when the gates approved it. The name is one clean word (core/actor.mjs).
export function approvedBy(issue) {
  const last = [...(issue.history ?? [])].reverse().find((entry) => entry.to === "approved");
  return last ? approverName(last.by) : "";
}

// The commit message: title, then the trailers. `extra` keeps trailers the
// stored patch already carried (a submitted patch's Co-authored-by).
export function commitMessage(factory, issue, extra = []) {
  const trailers = [
    `Issue: ${issue.id}`,
    `Requested-by: ${requestedBy(factory, issue)}`,
    approvedBy(issue) && `Approved-by: ${approvedBy(issue)}`,
    issue.built_by && `Built-by: ${issue.built_by}`,
    ...extra,
  ].filter(Boolean);
  return `${String(issue.title || issue.id).replace(/\s+/g, " ").trim()}\n\n${trailers.join("\n")}`;
}

// The author of the landed commit: a submitted patch keeps its own, any
// other is the setting, or Jaiph Factory.
export function commitAuthor(factory, issue, info) {
  if (issue.type === "patch" && issue.submitted && info?.author && info?.email) return { name: info.author, email: info.email };
  return parseAuthor(factory.config?.commitAuthor) ?? DEFAULT_AUTHOR;
}

// The patch Integrate gets for `issue`: its stored patch, rewritten as one
// mail with the commit message and author above. When the clone no longer
// has the patch's base, the stored patch goes as it is.
export async function integrationPatch(factory, issue) {
  const text = await factory.store.readPatch(issue.id);
  if (text === null) return null;
  let info = null;
  try {
    info = factory.repo.mailInfo(text);
  } catch {
    info = null;
  }
  const kept = String(info?.message ?? "").split("\n").filter((line) => /^(Co-authored-by|Submitted-by): /i.test(line));
  const author = commitAuthor(factory, issue, info);
  try {
    return factory.repo.squashDiffs(issue.patch.base_sha, [text], { author: author.name, email: author.email, date: "", message: commitMessage(factory, issue, kept) }).text;
  } catch (error) {
    factory.log?.(`${issue.id}: the patch keeps the builder's commit message (${error.message})`);
    return text;
  }
}
