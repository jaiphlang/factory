// Factories: the tree around this factory, from the top parent down to the
// deepest child, with what each is doing now. This factory's own children
// can be started and stopped; any factory with an address opens in a new tab.

import { api, attempt } from "../lib/api.js";
import { emptyState, h } from "../lib/dom.js";
import { chip } from "../lib/format.js";
import { paint, ui } from "../lib/state.js";
import { banners } from "./chrome.js";

const LABEL = { triage: "Triage", plan: "Plan", build: "Build", review: "Review", idle: "Idle", stopped: "Stopped" };

// Live blue while an agent works, the colour of a human wait otherwise, grey when idle or stopped.
function stagePill(node) {
  const tone = ["idle", "stopped"].includes(node.stage) ? "" : node.working ? "run" : node.stage === "plan" ? "plan" : "you";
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
  const [status, { tree, instance }] = await Promise.all([api("/status"), api("/factories")]);
  ui.status = status;
  paint([tree, instance, status.paused, status.children.length], () => [
    h("div", { class: "head" }, h("div", {}, h("h1", {}, "Factories"),
      h("p", {}, "Stop pauses a child; its issues and data stay."))),
    banners(),
    h("section", { class: "panel" },
      h("ul", { class: "factory-tree root" }, row(tree, instance, false)),
      status.children.length || tree.instance !== instance ? null
        : emptyState("No child factories.", h("a", { href: "#/settings" }, "Add one in Settings"))),
  ]);
}
