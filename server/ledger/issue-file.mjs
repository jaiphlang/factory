// One issue, one Markdown file.
//
// The header holds every short field as `key: <JSON value>`, so the file is
// both readable and exact. The long texts follow as sections, and the
// conversation as messages, each introduced by an HTML comment that does not
// show when the file is rendered:
//
//   ---
//   id: "I-0007"
//   state: "review"
//   ---
//
//   # I-0007: Fix the flaky retry test
//
//   <!-- factory:section request -->
//   ...
//   <!-- factory:message {"at":"…","by":"human","kind":"answer"} -->
//   ...
//
// History and runs are not in this file: they are rows in the ledger's
// append-only CSV logs.

const SECTIONS = [
  ["request", "body"],
  ["plan", "plan"],
  ["question", "question"],
  ["requested changes", "feedback"],
  ["error", "error"],
];
import { normalizePriority } from "../core/priority.mjs";
import { isSuggestedSafety, normalizeSafety } from "../core/safety.mjs";

// The three ranked fields, as createIssue stores them.
export function openingFields({ priority, safety, suggested_safety }) {
  return {
    priority: normalizePriority(priority),
    safety: safety === "" ? "" : normalizeSafety(safety),
    suggested_safety: isSuggestedSafety(suggested_safety) ? suggested_safety : "",
  };
}

const HEADER_FIELDS = [
  "id", "type", "title", "state", "source", "kind", "priority", "safety", "suggested_safety", "tier", "effort", "fingerprint", "summary",
  "attempts", "fresh", "review_fixes", "requests_from", "failed_from", "after_closed", "limit_retries", "interruptions", "interventions", "approved_patch_id", "approved_change_id", "commit", "landed_at", "reverted_by",
  "patch", "submitted", "confidence", "quality", "review", "key_changes", "merge", "external", "parent", "children", "after", "child", "hold", "delegated", "untrusted", "audited", "upstream", "undoes", "form", "created_at", "updated_at",
];
const MARK = "<!-- factory:";

// A line of free text that looks like one of our markers is escaped, so no
// request or agent answer can forge a section.
const escape = (text) => String(text ?? "").split("\n").map((line) => (line.startsWith(MARK) || line.startsWith(`\\${MARK}`) ? `\\${line}` : line)).join("\n");
const unescape = (text) => text.split("\n").map((line) => (line.startsWith(`\\${MARK}`) || line.startsWith(`\\\\${MARK}`) ? line.slice(1) : line)).join("\n");

export function serializeIssue(issue) {
  const out = ["---"];
  for (const key of HEADER_FIELDS) out.push(`${key}: ${JSON.stringify(issue[key] ?? null)}`);
  out.push("---", "", `# ${issue.id}: ${String(issue.title).replace(/\s+/g, " ")}`, "");
  for (const [name, field] of SECTIONS) {
    if (!issue[field]) continue;
    out.push(`${MARK}section ${name} -->`, escape(issue[field]).trimEnd(), "");
  }
  for (const message of issue.thread) {
    out.push(`${MARK}message ${JSON.stringify({ at: message.at, by: message.by, kind: message.kind })} -->`, escape(message.text).trimEnd(), "");
  }
  return `${out.join("\n").trimEnd()}\n`;
}

export function parseIssue(text) {
  const lines = text.split("\n");
  if (lines[0] !== "---") throw new Error("an issue file starts with a --- header");
  const end = lines.indexOf("---", 1);
  if (end === -1) throw new Error("the issue header is not closed");
  const issue = { thread: [], history: [], runs: [] };
  for (const line of lines.slice(1, end)) {
    const at = line.indexOf(": ");
    if (at === -1) continue;
    issue[line.slice(0, at)] = JSON.parse(line.slice(at + 2));
  }
  if (issue.safety) issue.safety = normalizeSafety(issue.safety);
  // Files written before priorities existed are medium.
  issue.priority = normalizePriority(issue.priority);
  // Older files named the model triage chose; it is now a tier of work that
  // agents.jh maps to agents. "sonnet" was the quick tier, "opus" the deep.
  if ("model" in issue) {
    issue.tier ??= issue.model === "sonnet" ? "quick" : issue.model === "opus" ? "deep" : "";
    delete issue.model;
  }
  for (const [, field] of SECTIONS) issue[field] = "";

  let target = null;
  let buffer = [];
  const flush = () => {
    if (!target) return;
    const value = unescape(buffer.join("\n")).trim();
    if (target.message) issue.thread.push({ ...target.message, text: value });
    else issue[target.field] = value;
  };
  for (const line of lines.slice(end + 1)) {
    if (line.startsWith(MARK) && line.endsWith(" -->")) {
      flush();
      buffer = [];
      const inner = line.slice(MARK.length, -4);
      if (inner.startsWith("message ")) target = { message: JSON.parse(inner.slice(8)) };
      else {
        const section = SECTIONS.find(([name]) => inner === `section ${name}`);
        target = section ? { field: section[1] } : null;
      }
    } else if (target) buffer.push(line);
  }
  flush();
  return issue;
}
