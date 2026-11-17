// The issue list: everything the factory was asked to do, and the form to
// ask for more.

import { api, attempt } from "../lib/api.js";
import { imageField } from "../lib/attach.js";
import { emptyState, h } from "../lib/dom.js";
import { hooks, paint, ui, view } from "../lib/state.js";
import { banners } from "./chrome.js";
import { oneBanner } from "./floor.js";
import { commandButton, issueItem, issuesAt, line, positions, STATIONS } from "./parts.js";

const PAGE = 25;

const FILTERS = {
  you: ["Needs you", (issue) => ["proposed", "needs_info", "plan_review", "review", "attention"].includes(issue.state)],
  open: ["Open", (issue) => !["done", "rejected", "reverted", "split"].includes(issue.state)],
  closed: ["Closed", (issue) => ["rejected", "reverted", "split"].includes(issue.state)],
  all: ["All", () => true],
};

// Order within a station: what an agent works on, then each queue in the
// factory's order (oldest first), then what waits on another issue or on you.
const RANK = { running: 0, queued: 1, blocked: 2, yours: 3 };

// The issues at one station of the line (#/issues/build), in line order.
function atStation(station, issues, policy) {
  const place = positions(issues);
  const here = issuesAt(station, issues)
    .sort((a, b) => (RANK[place.get(a.id)?.tone] ?? 4) - (RANK[place.get(b.id)?.tone] ?? 4) || String(a.created_at).localeCompare(String(b.created_at)));
  const building = here.filter((issue) => issue.state === "building").length;
  const how = {
    build: `${building} of ${policy.max_parallel_builds} building at once`,
    merge: "One patch at a time",
    land: "One patch at a time; a moved base goes back to merge",
  }[station.key];
  return [
    h("div", { class: "row station-bar" }, h("b", {}, station.label), h("span", { class: "muted" }, how ?? station.caption),
      h("a", { class: "button small", href: "#/issues" }, "Show all")),
    here.length
      ? h("div", { class: "list" }, here.map((issue) => issueItem(issue, { note: place.get(issue.id)?.note })))
      : emptyState(`No issues at ${station.label}.`),
  ];
}

const toggleForm = () => {
  ui.newIssue = !ui.newIssue;
  hooks.refresh(true);
};

export async function issuesView(arg = "") {
  const [status, { issues }] = await Promise.all([api("/status"), api("/issues")]);
  ui.status = status;
  const station = STATIONS.find((entry) => entry.key === arg);
  paint([issues, arg, ui.inboxFilter, ui.issueLimit, ui.newIssue, status.paused, status.setup, status.usage.state, status.usage.probing], () => {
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
        h("h1", {}, "Issues"),
        commandButton({ class: "primary", onclick: toggleForm }, ui.newIssue ? "Close" : "New issue", ui.newIssue ? "" : "new-issue")),
      oneBanner(banners()),
      ui.newIssue ? h("form", { class: "panel", onsubmit: submit },
        h("div", { class: "field" }, h("label", { for: "title" }, "Title"),
          h("input", { type: "text", id: "title", name: "title", required: true, maxlength: 200, "data-keep": "new-title", })),
        h("div", { class: "field" }, h("label", { for: "body" }, "Details"),
          imageField({ id: "body", name: "body", "data-keep": "new-body", class: "tall" })),
        h("div", { class: "row gap-top" }, h("button", { type: "submit" }, "Add issue"))) : null,
      h("section", { class: "panel" }, line(issues, status.policy, station?.key)),
      h("section", { class: "panel" },
        h("div", { class: "tabs", role: "tablist" }, Object.entries(FILTERS).map(([key, [label, test]]) =>
          h("button", { role: "tab", "aria-selected": String(!station && ui.inboxFilter === key), onclick: () => {
            ui.inboxFilter = key;
            ui.issueLimit = PAGE;
            if (station) location.hash = "#/issues";
            else hooks.refresh(true);
          } }, `${label} ${issues.filter(test).length}`)),
          station ? h("button", { role: "tab", "aria-selected": "true" }, `${station.label} ${issuesAt(station, issues).length}`) : null),
        station ? atStation(station, issues, status.policy)
          : shown.length ? [
            h("div", { class: "list" }, shown.slice(0, ui.issueLimit ?? PAGE).map((issue) => issueItem(issue))),
            shown.length > (ui.issueLimit ?? PAGE)
              ? h("div", { class: "row gap-top" }, h("span", { class: "muted" }, `Showing ${ui.issueLimit ?? PAGE} of ${shown.length}`),
                h("button", { class: "small", onclick: () => { ui.issueLimit = (ui.issueLimit ?? PAGE) + PAGE; hooks.refresh(true); } }, "Load more"))
              : null,
          ] : emptyState("No issues here.")),
    ];
  });
  if (ui.focusNewIssue) {
    ui.focusNewIssue = false;
    view.querySelector("#title")?.focus();
  }
}
