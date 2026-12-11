// Fold the field changes one actor wrote in one settle into that settle's
// state-change, for display. The ledger still lists every field change. This
// file imports nothing so the server can load it (see docs/architecture.md).

const SETTLE_STATES = ["ready", "plan_review", "needs_info", "split", "rejected"];
const SETTLE_MESSAGES = ["question", "declined", "split"];

// The settle note ends with the rating, "(safety N)", or "(risk N)" before safety.
export function stripRatingNote(note) {
  return note?.replace(/\s*\((?:safety|risk) [^)]*\)\s*$/, "") ?? note;
}

// Last value of each field the settle wrote, in the Floor's order. Empty
// and unchanged values are omitted (unchanged fields are never in `fields`).
export function settleLine(note, fields) {
  const last = Object.fromEntries(fields.map((entry) => [entry.field, entry.to]));
  const parts = [];
  if (last.safety) parts.push(`safety ${last.safety}`);
  if (last.risk) parts.push(`risk ${last.risk}`);
  if (last.priority) parts.push(`${last.priority} priority`);
  if (last.tier) parts.push(`${last.tier} tier`);
  if (last.effort) parts.push(`${last.effort} effort`);
  if (last.after) parts.push(`after ${last.after}`);
  return [stripRatingNote(note), ...parts].filter(Boolean).join(" · ");
}

// `items` are {kind, entry} in time order. Field changes by triage that sit
// before a settle fold into it; a question, decline note or split note in
// between stays a message of its own. Anything else flushes the fields.
export function foldSettle(items) {
  const out = [];
  let pending = [];
  const flush = () => { out.push(...pending); pending = []; };
  for (const item of items) {
    if (item.kind === "field" && item.entry.by === "triage") { pending.push(item); continue; }
    if (item.kind === "message" && pending.length && SETTLE_MESSAGES.includes(item.entry.kind)) {
      out.push(item);
      continue;
    }
    if (item.kind === "state" && pending.length && SETTLE_STATES.includes(item.entry.to)) {
      out.push({ ...item, fields: pending.map((p) => p.entry) });
      pending = [];
      continue;
    }
    flush();
    out.push(item);
  }
  flush();
  return out;
}
