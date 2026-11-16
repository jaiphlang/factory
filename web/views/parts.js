// Pieces more than one page shows.

import { h } from "../lib/dom.js";
import { chip, riskChip, SEVERITY_TONE, stateChip } from "../lib/format.js";

// One issue as a row in a list.
export function issueItem(issue) {
  const stats = issue.patch ? `${issue.patch.files} file(s) +${issue.patch.insertions} −${issue.patch.deletions}` : "";
  return h("a", { class: "item", href: `#/issue/${issue.id}` },
    h("span", { class: "id" }, issue.id),
    h("span", {},
      h("div", { class: "title" }, issue.title),
      h("div", { class: "sub" }, [issue.error || issue.summary || issue.source, issue.parent ? `part of ${issue.parent}` : "", issue.after && issue.state === "ready" ? `waits for ${issue.after}` : "", stats].filter(Boolean).join(" · "))),
    h("span", { class: "row" },
      issue.type === "flows" ? chip("workflow edit", "agent") : null,
      issue.external ? chip(`${issue.external.type} #${issue.external.id}`) : null,
      issue.severity ? chip(issue.severity, SEVERITY_TONE[issue.severity]) : null,
      riskChip(issue.risk),
      stateChip(issue.state)));
}

export function select(value, options, onchange) {
  return h("select", { onchange: (event) => onchange(event.target.value) },
    options.map(([key, label]) => h("option", { value: key, selected: key === String(value) }, label)));
}
