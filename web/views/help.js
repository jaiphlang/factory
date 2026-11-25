// Help: a searchable reference. How this factory decides things, with its
// current settings filled in. The right-hand column holds the assistant
// (views/assistant.js); below the content on narrow screens.

import { api } from "../lib/api.js";
import { emptyState, h } from "../lib/dom.js";
import { prose } from "../lib/format.js";
import { keyLabel, isMac } from "../lib/shortcuts.js";
import { hooks, paint, ui } from "../lib/state.js";
import { assistantPanel } from "./assistant.js";
import { filterSections, helpSections } from "./help-content.js";

let query = "";

function entries(section, searching) {
  if (section.kind === "keys") {
    return h("ul", { class: "plain-list keys" }, section.entries.map((entry) => h("li", {}, h("span", {}, entry.title), h("kbd", { class: "key-hint" }, entry.key))));
  }
  if (section.kind === "facts") {
    return h("dl", { class: "facts" }, section.entries.map((entry) => [h("dt", {}, entry.title), h("dd", {}, entry.value)]));
  }
  if (section.kind === "steps") {
    return h("dl", { class: "facts" }, section.entries.map((entry) => [h("dt", {}, entry.title), h("dd", {}, entry.lines.join(" "))]));
  }
  // One accordion: the browser keeps a single section open (shared name).
  // While searching, every match is open.
  return h("div", { class: "stack" }, section.entries.map((entry) =>
    h("details", { class: "help-entry", name: searching ? null : "help", open: searching }, h("summary", {}, entry.title), prose(entry.lines.join("\n")))));
}

function results(sections) {
  const found = filterSections(sections, query);
  if (!found.length) return emptyState(`Nothing in Help matches "${query.trim()}".`, h("button", { class: "small", onclick: () => { query = ""; hooks.refresh(true); } }, "Clear search"));
  return h("div", { class: "stack" }, found.map((section) =>
    h("section", { class: "panel help-section" }, h("h2", {}, section.title), entries(section, Boolean(query.trim())))));
}

export async function helpView() {
  const status = await api("/status");
  ui.status = status;
  paint([status.policy, status.isolation, status.base_branch, status.clone.path, status.ledger, status.version, status.project, status.flows, status.usage?.last?.tiers, status.budget], () => {
    const sections = helpSections(status, hooks.commands, isMac, keyLabel);
    const list = h("div", { class: "help-results" }, results(sections));
    const search = h("input", {
      type: "search", name: "help-search", class: "grow", "data-keep": "help-search", value: query,
      placeholder: "Search", "aria-label": "Search Help",
      oninput: (event) => { query = event.target.value; list.replaceChildren(results(sections)); },
    });
    return [
      h("div", { class: "head" }, h("div", {}, h("h1", {}, "Help"), h("p", {}, "An orchestration layer for agents: orchestration, human–agent communication, progress tracking. How this factory decides things."))),
      h("div", { class: "help-layout" },
        h("div", { class: "stack" }, h("label", { class: "search-field grow" }, "Search", search), list),
        h("aside", { class: "help-side", "aria-label": "Assistant" }, assistantPanel(status.budget))),
    ];
  });
}
