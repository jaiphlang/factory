// Factories: the tree around this factory, from the top parent down to the
// deepest child, with what each is doing now. This factory's own children
// can be started and stopped; any factory with an address opens in a new tab.

import { api, attempt } from "../lib/api.js";
import { emptyState, h } from "../lib/dom.js";
import { chip } from "../lib/format.js";
import { paint, ui } from "../lib/state.js";
import { banners } from "./chrome.js";
import { needsPanel } from "./child-needs.js";
import { saveSetting } from "./parts.js";

const LABEL = { triage: "Triage", plan: "Plan", build: "Build", review: "Review", idle: "Idle", stopped: "Stopped" };

// Live blue while an agent works, the colour of a human wait otherwise, grey when idle or stopped.
function stagePill(node) {
  const tone = ["idle", "stopped"].includes(node.stage) ? "" : node.working ? "run" : "you";
  const pill = chip(LABEL[node.stage] ?? LABEL.stopped, tone, tone === "run");
  if (node.detail) pill.title = node.detail;
  return pill;
}

// Start for a stopped child, Stop for a running one; off when it does not answer.
function switchButton(node) {
  const stopped = node.stage === "stopped";
  const action = stopped ? "start" : "stop";
  const button = h("button", {
    class: "small",
    disabled: !node.reachable,
    title: node.reachable ? null : "Not reachable",
    onclick: async () => {
      button.disabled = true;
      const done = await attempt(() => api(`/factories/${encodeURIComponent(node.id)}/${action}`, {}), `${stopped ? "Started" : "Stopped"} ${node.id}`);
      if (!done) button.disabled = false;
    },
  }, stopped ? "Start" : "Stop");
  return button;
}

function row(node, here, underHere) {
  const current = Boolean(node.instance) && node.instance === here;
  const name = node.name || node.id || "factory";
  return h("li", {},
    h("div", { class: `factory-row${current ? " current" : ""}`, "aria-current": current ? "true" : null },
      h("strong", {}, name),
      node.id && node.id !== name ? h("span", { class: "mono muted" }, node.id) : null,
      current ? h("span", { class: "muted" }, "this factory") : null,
      stagePill(node),
      node.reachable ? null : h("span", { class: "muted", title: node.error || null }, "not reachable"),
      h("span", { class: "factory-actions" },
        underHere && node.id ? switchButton(node) : null,
        !current && node.url ? h("a", { href: node.url, target: "_blank", rel: "noopener noreferrer", title: `Open ${name} in a new tab` }, "Open") : null)),
    node.children.length ? h("ul", { class: "factory-tree" }, node.children.map((child) => row(child, here, current))) : null);
}

export async function factoriesView() {
  const [status, { tree, instance }, needs] = await Promise.all([api("/status"), api("/factories"), api("/needs")]);
  ui.status = status;
  paint([tree, instance, status.paused, status.children, needs], () => [
    h("div", { class: "head" }, h("div", {}, h("h1", {}, "Factories ", chip("experimental", "you")),
      h("p", {}, "Stop pauses a child; its issues and data stay."))),
    banners(),
    needsPanel(needs),
    h("section", { class: "panel" },
      h("ul", { class: "factory-tree root" }, row(tree, instance, false))),
    childrenPanel(status),
  ]);
}

// Child factories this one can delegate issues to. A token is never shown.
function childrenPanel(status) {
  const children = status.children ?? [];
  const gate = (label, control, note) => h("div", { class: "field" }, h("label", {}, label), control, note ? h("p", { class: "muted hint" }, note) : null);
  const add = async (event) => {
    event.preventDefault();
    const form = event.target;
    const id = form.child_id.value.trim();
    const had = (ui.status.children ?? []).some((child) => child.id === id);
    await saveSetting({ add_child: { id, url: form.child_url.value, token: form.child_token.value } }, form.child_id);
    // Added: empty the form the redraw kept. On failure, what was typed stays.
    if (had || !ui.status.children?.some((child) => child.id === id)) return;
    for (const key of ["child-id", "child-url", "child-token"]) {
      const node = document.querySelector(`[data-keep="${key}"]`);
      if (node) node.value = "";
    }
  };
  return h("section", { class: "panel" }, h("h2", {}, "Child factories"),
    children.length
      ? h("dl", { class: "facts" }, children.map((child) => [
          h("dt", {}, child.id),
          h("dd", {}, h("span", { class: "mono wrap" }, child.url), " ",
            child.token ? chip("token set", "ok") : chip("no token", "you"), " ",
            child.source === "settings"
              ? h("button", { class: "small", onclick: (event) => saveSetting({ remove_child: child.id }, event.target) }, "Remove")
              : h("span", { class: "muted caption" }, "in factory.json")),
        ]))
      : emptyState("No child factories."),
    h("details", { class: "more" }, h("summary", {}, "Add a child"),
      h("form", { onsubmit: add },
        gate("Id", h("input", { type: "text", name: "child_id", class: "mono", "data-keep": "child-id", placeholder: "web", "aria-label": "Child id" })),
        gate("URL", h("input", { type: "url", name: "child_url", class: "mono", "data-keep": "child-url", placeholder: "http://127.0.0.1:7434", "aria-label": "Child URL" })),
        gate("Token", h("input", { type: "password", name: "child_token", autocomplete: "off", "data-keep": "child-token", "aria-label": "Child token" }), "The child's FACTORY_TOKEN, never shown again"),
        h("button", { type: "submit" }, "Add child"))));
}
