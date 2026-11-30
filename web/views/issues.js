// The issue list: everything the factory was asked to do, and the form to
// ask for more.

import { api, attempt } from "../lib/api.js";
import { imageField } from "../lib/attach.js";
import { emptyState, h, icon, tabAttrs, tabKeys, toast } from "../lib/dom.js";
import { debounce } from "../lib/debounce.js";
import { closeNewIssue, hooks, issueIdsOf, paint, ui, view } from "../lib/state.js";
import { banners, legend } from "./chrome.js";
import { arrange } from "./issue-filter.js";
import { commandButton, issueItem, keyAttrs, keyHint, issuesAt, line, lineOrder, OLD_STATION_HREFS, positions, prioritySelect, STATIONS } from "./parts.js";

const PAGE = 25;

// Typing waits for a pause, then redraws the list with the new filter.
const applyQuery = debounce((text) => {
  ui.issueQuery = text;
  ui.issueLimit = PAGE;
  hooks.redraw();
});

function listTools() {
  const newest = (ui.issueSort ?? "desc") === "desc";
  return h("div", { class: "list-tools" },
    h("button", { type: "button", class: "small", "aria-label": "Sort by date", onclick: () => { ui.issueSort = newest ? "asc" : "desc"; hooks.redraw(); } },
      newest ? "Newest first" : "Oldest first"),
    h("input", { type: "search", "data-keep": "issue-query", "aria-label": "Filter issues", placeholder: "Filter issues", value: ui.issueQuery ?? "",
      oninput: (event) => applyQuery(event.target.value) }));
}

function emptyYou() {
  if (ui.listFilter !== "you") return emptyState("No issues here.");
  return emptyState("Nothing is waiting for you.", h("div", { class: "row" },
    h("button", { class: "small", onclick: () => { ui.listFilter = "open"; ui.issueLimit = PAGE; hooks.redraw(); } }, "Show open"),
    h("button", { class: "small", onclick: () => { ui.newIssue = true; ui.createAnother = true; ui.focusNewIssue = true; hooks.redraw(); } }, "New issue")));
}

const FILTERS = {
  you: ["Needs you", (issue) => ["needs_info", "plan_review", "review", "attention"].includes(issue.state)],
  open: ["Open", (issue) => !["done", "rejected", "reverted", "split"].includes(issue.state)],
  closed: ["Closed", (issue) => ["rejected", "reverted", "split"].includes(issue.state)],
  all: ["All", () => true],
};

// Order within a station: what an agent works on, then each queue in the
// factory's order (by priority, then oldest first), then what waits on
// another issue or on you.
const RANK = { running: 0, queued: 1, blocked: 2, yours: 3 };

// The issues at one station of the line (#/issues/build), in line order.
function atStation(station, issues, policy) {
  const place = positions(issues);
  const here = issuesAt(station, issues)
    .sort((a, b) => (RANK[place.get(a.id)?.tone] ?? 4) - (RANK[place.get(b.id)?.tone] ?? 4) || lineOrder(a, b));
  const building = here.filter((issue) => issue.state === "building").length;
  const how = {
    build: `${building} of ${policy.max_parallel_builds} building at once`,
    integrate: "Approved patches in landing order; the full tests run once, then each passing patch lands",
  }[station.key];
  return [
    h("div", { class: "row station-bar" }, h("b", {}, station.label), h("span", { class: "muted" }, how ?? station.caption),
      h("a", { class: "button small", href: "#/issues" }, "Show all")),
    here.length
      ? h("div", { class: "list" }, here.map((issue) => issueItem(issue, { note: place.get(issue.id)?.note })))
      : emptyState(`No issues at ${station.label}.`),
  ];
}

// Attach patch: a .patch or .diff file sent with the issue. The patch is the
// work and its subject the title, so the message becomes optional.
function patchControl() {
  const input = h("input", { type: "file", id: "patch", accept: ".patch,.diff", hidden: true, "aria-label": "Patch file" });
  const button = h("button", { type: "button", "data-cmd": "attach-patch", onclick: () => input.click() }, "Attach patch");
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    button.textContent = file ? `Patch: ${file.name}` : "Attach patch";
    const body = input.closest("form")?.querySelector("#body");
    if (body) body.required = !file;
  });
  return [input, button];
}

const toggleForm = () => {
  ui.newIssue = !ui.newIssue;
  ui.createAnother = true;
  hooks.redraw();
};

export async function issuesView(arg = "") {
  const [status, { issues }] = await Promise.all([api("/status"), api("/issues")]);
  ui.status = status;
  ui.issueIds = issueIdsOf(issues);
  const station = STATIONS.find((entry) => entry.href === `#/issues/${OLD_STATION_HREFS[arg] ?? arg}`);
  paint([issues, arg, ui.listFilter, ui.issueLimit, ui.issueSort, ui.issueQuery, ui.newIssue, ui.createAnother, status.paused, status.setup, status.usage.state, status.usage.probing, status.lane_hold, ui.legendHidden], () => {
    const shown = arrange(issues.filter(FILTERS[ui.listFilter][1]), ui.issueQuery ?? "", ui.issueSort);
    const submit = (event) => {
      event.preventDefault();
      const form = event.target;
      attempt(async () => {
        const file = form.querySelector("#patch")?.files?.[0];
        const fields = { body: form.querySelector("#body").value, priority: form.querySelector("#priority").value };
        const suggested = form.querySelector("#suggested-risk").value;
        if (suggested) fields.suggested_risk = Number(suggested);
        const issue = await api("/issues", file ? { ...fields, patch: await file.text(), name: file.name } : fields);
        form.reset();
        if (file) {
          form.querySelector('[data-cmd="attach-patch"]').textContent = "Attach patch";
          form.querySelector("#body").required = true;
        }
        if (ui.createAnother) {
          ui.focusNewIssue = true;
          const title = issue.title || fields.body.split("\n").map((line) => line.replace(/^[#\s]+/, "").replace(/\s+/g, " ").trim()).find(Boolean);
          toast("Created", false, { text: issue.id, href: `#/issue/${issue.id}`, after: title });
          return;
        }
        ui.newIssue = false;
        location.hash = `#/issue/${issue.id}`;
        toast("Sent");
      });
    };
    return [
      h("section", { class: "panel" }, line(issues, status.policy, station?.key, status.lane_hold), legend(issues)),
      banners(),
      ui.newIssue ? h("form", { class: "panel", onsubmit: submit },
        h("div", { class: "field" }, h("label", { for: "body" }, "Message"),
          imageField({ id: "body", name: "body", required: true, "data-keep": "new-body", class: "tall edge-approve",
            hint: "Drop or paste images (PNG, JPEG, GIF, WebP) to attach them. Agents open them as files. Refer to other issues by id, like I-0042." })),
        h("div", { class: "field field-pair" },
          h("div", { class: "pair-item" }, h("label", { for: "priority" }, "Priority"), prioritySelect("medium", { id: "priority", name: "priority" })),
          h("div", { class: "pair-item" }, h("label", { for: "suggested-risk" }, "Suggested risk"),
            h("select", { id: "suggested-risk", name: "suggested_risk" },
              h("option", { value: "", selected: true }, "Not set"),
              ...Array.from({ length: 10 }, (_, i) => h("option", { value: String(i + 1) }, String(i + 1)))))),
        h("div", { class: "row actions" },
          h("button", { ...keyAttrs("primary", "Send"), type: "submit", class: "btn-approve", "data-cmd": "send-issue", "data-primary": "" },
            icon("M3 5h18v14H3z", "m3 7 9 6 9-6"), "Send", keyHint("primary")),
          commandButton({ type: "button", "data-cancel": "", onclick: toggleForm }, "Cancel", "cancel"),
          patchControl(),
          h("label", { class: "check" },
            h("input", { type: "checkbox", id: "create-another", checked: ui.createAnother, onchange: (event) => { ui.createAnother = event.target.checked; } }),
            "Create another")),
        ) : null,
      h("section", { class: "panel" },
        h("div", { class: "tabs-row" },
          h("div", { class: "tabs", role: "tablist", onkeydown: tabKeys }, Object.entries(FILTERS).map(([key, [label, test]]) =>
            h("button", { ...tabAttrs(!station && ui.listFilter === key, "issues-panel"), onclick: () => {
              ui.listFilter = key;
              ui.issueLimit = PAGE;
              closeNewIssue();
              if (station) location.hash = "#/issues";
              else hooks.redraw();
            } }, `${label} ${issues.filter(test).length}`)),
            station ? h("button", { ...tabAttrs(true, "issues-panel") }, `${station.label} ${issuesAt(station, issues).length}`) : null),
          station ? null : listTools()),
        h("div", { id: "issues-panel", role: "tabpanel" }, station ? atStation(station, issues, status.policy)
          : shown.length ? [
            h("div", { class: "list" }, shown.slice(0, ui.issueLimit ?? PAGE).map((issue) => issueItem(issue))),
            shown.length > (ui.issueLimit ?? PAGE)
              ? h("div", { class: "row gap-top" }, h("span", { class: "muted" }, `Showing ${ui.issueLimit ?? PAGE} of ${shown.length}`),
                h("button", { class: "small", onclick: () => { ui.issueLimit = (ui.issueLimit ?? PAGE) + PAGE; hooks.redraw(); } }, "Load more"))
              : null,
          ] : ui.issueQuery ? emptyState("No issues match.") : emptyYou())),
    ];
  });
  const body = ui.newIssue && (ui.newIssueDraft || ui.focusNewIssue) ? view.querySelector("#body") : null;
  if (body && ui.newIssueDraft) {
    if (!body.value) body.value = ui.newIssueDraft;
    ui.newIssueDraft = "";
  }
  if (ui.focusNewIssue) {
    ui.focusNewIssue = false;
    body?.focus();
  }
}
