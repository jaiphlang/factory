// Pieces more than one page shows.

import { h } from "../lib/dom.js";
import { chip, riskChip, SEVERITY_TONE, stateChip } from "../lib/format.js";

// The stations of the line, left to right: a key for the address, a label,
// the states an issue is in while it is there, and what happens there.
export const STATIONS = [
  ["inbox", "Inbox", ["proposed", "queued", "needs_info"], "arrives"],
  ["triage", "Triage", ["triaging"], "agent plans"],
  ["plan", "Plan", ["plan_review"], "you approve"],
  ["build", "Build", ["ready", "building"], "agent writes a patch"],
  ["merge", "Merge", ["built", "merging"], "agent reviews, 1 at a time"],
  ["review", "Review", ["review"], "you decide"],
  ["land", "Land", ["approved", "landing"], "scripts, 1 at a time"],
  ["done", "Done", ["done"], "committed"],
].map(([key, label, states, caption]) => ({ key, label, states, caption }));

const RUNNING = ["triaging", "building", "merging", "landing"];
const YOURS = ["proposed", "needs_info", "plan_review", "review"];
const QUEUES = ["queued", "ready", "built", "approved"];

function ordinal(n) {
  return n === 1 ? "next" : `${n}${n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th"} in line`;
}

// Why each issue is where it is: an agent works on it ("running"), it waits
// for you ("yours"), for another issue ("blocked"), or for its turn
// ("queued", with its place in line). Turns follow the factory's order,
// oldest first, within each waiting state.
export function positions(issues) {
  const byId = new Map(issues.map((issue) => [issue.id, issue]));
  const turns = new Map();
  const out = new Map();
  for (const issue of [...issues].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))) {
    const dependency = issue.after ? byId.get(issue.after) : null;
    let place = { tone: issue.state === "done" ? "done" : "", note: "" };
    if (RUNNING.includes(issue.state)) place = { tone: "running", note: "" };
    else if (YOURS.includes(issue.state)) place = { tone: "yours", note: "" };
    else if (issue.state === "ready" && dependency && dependency.state !== "done") place = { tone: "blocked", note: `after ${dependency.id}` };
    else if (QUEUES.includes(issue.state)) {
      const turn = (turns.get(issue.state) ?? 0) + 1;
      turns.set(issue.state, turn);
      place = { tone: "queued", note: ordinal(turn) };
    }
    out.set(issue.id, place);
  }
  return out;
}

// One issue as a row in a list, with an optional note on its place in line.
// The options are an object so `list.map(issueItem)` passes nothing by index.
export function issueItem(issue, options) {
  const note = typeof options === "object" && options ? options.note ?? "" : "";
  const stats = issue.patch ? `${issue.patch.files} file(s) +${issue.patch.insertions} −${issue.patch.deletions}` : "";
  return h("a", { class: "item", href: `#/issue/${issue.id}` },
    h("span", { class: "id" }, issue.id),
    h("span", {},
      h("div", { class: "title" }, issue.title),
      h("div", { class: "sub" }, [issue.error || issue.summary || issue.source, issue.parent ? `part of ${issue.parent}` : "", issue.after && issue.state === "ready" && !note ? `waits for ${issue.after}` : "", stats].filter(Boolean).join(" · "))),
    h("span", { class: "row" },
      issue.type === "flows" ? chip("workflow edit", "agent") : null,
      issue.external ? chip(`${issue.external.type} #${issue.external.id}`) : null,
      issue.severity ? chip(issue.severity, SEVERITY_TONE[issue.severity]) : null,
      riskChip(issue.risk),
      note ? chip(note) : null,
      stateChip(issue.state)));
}

export function select(value, options, onchange) {
  return h("select", { onchange: (event) => onchange(event.target.value, event.target) },
    options.map(([key, label]) => h("option", { value: key, selected: key === String(value) }, label)));
}
