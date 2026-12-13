// Which JSON fields each issue action accepts. A body with any other field
// is refused with 400 before the issue changes. `by` is set by the HTTP
// layer; it is never a client field. The parent proxy only forwards a
// smaller set (action, text, plan) and adds via.

import { HttpError } from "./errors.mjs";

// Actions that read a note from `text` (required or optional).
const NOTE = new Set([
  "comment", "answer", "revise_plan", "request_changes", "send_to_build",
  "reject", "reopen", "approve", "approve_plan",
]);

// Actions the parent proxy may post; they may carry `via`.
const VIA = new Set([
  "approve", "approve_plan", "revise_plan", "request_changes", "answer", "comment", "reject",
]);

// Fields the parent proxy accepts on the body and may forward (it always adds via).
export const PARENT_ACTION_FIELDS = new Set(["action", "text", "plan", "via"]);

export function fieldsFor(action) {
  const fields = new Set(["action"]);
  if (NOTE.has(action)) fields.add("text");
  if (action === "approve_plan") fields.add("plan");
  if (action === "priority") fields.add("priority");
  if (action === "request_changes" || action === "retry") fields.add("fresh");
  if (action === "reject") fields.add("dependents");
  if (VIA.has(action)) fields.add("via");
  return fields;
}

function refuse(action, field, takesNote) {
  const name = action || "action";
  throw new HttpError(400, takesNote
    ? `${name} does not take ${field}; use text for a note`
    : `${name} does not take ${field}`);
}

// Refuses a client body field this action does not accept. Names the field,
// never its value. When the action takes a note, the sentence points at text.
export function assertActionFields(action, body) {
  const allowed = fieldsFor(action);
  const unknown = Object.keys(body ?? {}).filter((key) => !allowed.has(key));
  if (!unknown.length) return;
  refuse(action, unknown[0], allowed.has("text"));
}

// Refuses a field the parent proxy will not forward (same 400 shape).
export function assertParentActionFields(body) {
  const unknown = Object.keys(body ?? {}).filter((key) => !PARENT_ACTION_FIELDS.has(key));
  if (!unknown.length) return;
  const action = typeof body?.action === "string" ? body.action : "";
  refuse(action, unknown[0], true);
}
