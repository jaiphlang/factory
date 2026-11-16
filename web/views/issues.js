// The issue list: everything the factory was asked to do, and the form to
// ask for more.

import { api, attempt } from "../lib/api.js";
import { imageField } from "../lib/attach.js";
import { h } from "../lib/dom.js";
import { hooks, paint, ui } from "../lib/state.js";
import { banners } from "./chrome.js";
import { issueItem } from "./parts.js";

const FILTERS = {
  open: ["Open", (issue) => !["done", "rejected", "reverted", "split"].includes(issue.state)],
  you: ["Needs you", (issue) => ["proposed", "needs_info", "plan_review", "review", "attention"].includes(issue.state)],
  done: ["Done", (issue) => issue.state === "done"],
  closed: ["Closed", (issue) => ["rejected", "reverted", "split"].includes(issue.state)],
  all: ["All", () => true],
};

export async function issuesView() {
  const [status, { issues }] = await Promise.all([api("/status"), api("/issues")]);
  ui.status = status;
  paint([issues, ui.inboxFilter, ui.newIssue, status.paused, status.setup, status.usage.state, status.usage.probing], () => {
    const shown = issues.filter(FILTERS[ui.inboxFilter][1]);
    const submit = (event) => {
      event.preventDefault();
      const form = event.target;
      attempt(async () => {
        const issue = await api("/issues", { title: form.title.value, body: form.querySelector("#body").value });
        form.reset();
        ui.newIssue = false;
        location.hash = `#/issue/${issue.id}`;
      }, "Issue added");
    };
    return [
      h("div", { class: "head" },
        h("div", {}, h("h1", {}, "Issues"),
          h("p", {}, "Everything the factory is asked to do: what you add, what connectors import, files from the drop folder, and audit findings.")),
        h("button", { class: "primary", onclick: () => { ui.newIssue = !ui.newIssue; hooks.refresh(true); } }, ui.newIssue ? "Close" : "New issue")),
      banners(),
      ui.newIssue ? h("form", { class: "panel", onsubmit: submit },
        h("div", { class: "field" }, h("label", { for: "title" }, "Title"),
          h("input", { type: "text", id: "title", name: "title", required: true, maxlength: 200, "data-keep": "new-title", placeholder: "Fix the flaky retry test" })),
        h("div", { class: "field" }, h("label", { for: "body" }, "Details"),
          imageField({ id: "body", name: "body", "data-keep": "new-body", style: "min-height:140px", placeholder: "What should change, and how will we know it worked? Paste or drop screenshots and mockups here." })),
        h("div", { class: "row", style: "margin-top:12px" }, h("button", { class: "primary", type: "submit" }, "Add issue"),
          h("span", { class: "muted" }, "Triage reads it against the backlog: it may plan it, split it into several issues, or fold it into one not built yet."))) : null,
      h("section", { class: "panel" },
        h("div", { class: "tabs", role: "tablist" }, Object.entries(FILTERS).map(([key, [label, test]]) =>
          h("button", { role: "tab", "aria-selected": String(ui.inboxFilter === key), onclick: () => { ui.inboxFilter = key; hooks.refresh(true); } },
            `${label} ${issues.filter(test).length}`))),
        shown.length ? h("div", { class: "list" }, shown.map(issueItem)) : h("div", { class: "empty" }, "No issues here.")),
    ];
  });
}
