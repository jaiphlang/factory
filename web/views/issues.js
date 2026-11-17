// The issue list: everything the factory was asked to do, and the form to
// ask for more.

import { api, attempt } from "../lib/api.js";
import { imageField } from "../lib/attach.js";
import { h } from "../lib/dom.js";
import { hooks, paint, ui } from "../lib/state.js";
import { banners } from "./chrome.js";
import { issueItem, positions, STATIONS } from "./parts.js";

const FILTERS = {
  open: ["Open", (issue) => !["done", "rejected", "reverted", "split"].includes(issue.state)],
  you: ["Needs you", (issue) => ["proposed", "needs_info", "plan_review", "review", "attention"].includes(issue.state)],
  done: ["Done", (issue) => issue.state === "done"],
  closed: ["Closed", (issue) => ["rejected", "reverted", "split"].includes(issue.state)],
  all: ["All", () => true],
};

// Order within a station: what an agent works on, then each queue in the
// factory's order (oldest first), then what waits on another issue or on you.
const RANK = { running: 0, queued: 1, blocked: 2, yours: 3 };

// The issues at one station of the line (#/issues/build), in line order.
function atStation(station, issues, policy) {
  const place = positions(issues);
  const here = issues.filter((issue) => station.states.includes(issue.state))
    .sort((a, b) => (RANK[place.get(a.id)?.tone] ?? 4) - (RANK[place.get(b.id)?.tone] ?? 4) || String(a.created_at).localeCompare(String(b.created_at)));
  const building = here.filter((issue) => issue.state === "building").length;
  const how = {
    build: `${building} of ${policy.max_parallel_builds} building at once (max_parallel_builds); the rest wait their turn or for the issue they come after.`,
    merge: "Merging and landing share one lane: one patch at a time, merged against the newest code.",
    land: "Merging and landing share one lane. A patch whose base moved since review goes back to merge to be replayed.",
  }[station.key];
  return [
    h("div", { class: "row station-bar" }, h("b", {}, station.label), h("span", { class: "muted" }, how ?? station.caption),
      h("a", { class: "button small", href: "#/issues" }, "Show all")),
    here.length
      ? h("div", { class: "list" }, here.map((issue) => issueItem(issue, { note: place.get(issue.id)?.note })))
      : h("div", { class: "empty" }, `No issues at ${station.label}.`),
  ];
}

export async function issuesView(arg = "") {
  const [status, { issues }] = await Promise.all([api("/status"), api("/issues")]);
  ui.status = status;
  const station = STATIONS.find((entry) => entry.key === arg);
  paint([issues, arg, ui.inboxFilter, ui.newIssue, status.paused, status.setup, status.usage.state, status.usage.probing], () => {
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
          h("button", { role: "tab", "aria-selected": String(!station && ui.inboxFilter === key), onclick: () => {
            ui.inboxFilter = key;
            if (station) location.hash = "#/issues";
            else hooks.refresh(true);
          } }, `${label} ${issues.filter(test).length}`))),
        station ? atStation(station, issues, status.policy)
          : shown.length ? h("div", { class: "list" }, shown.map((issue) => issueItem(issue))) : h("div", { class: "empty" }, "No issues here.")),
    ];
  });
}
