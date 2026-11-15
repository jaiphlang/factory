// Settings: the check command, the gates, and where the factory runs.

import { api, attempt } from "../lib/api.js";
import { h } from "../lib/dom.js";
import { ago, chip } from "../lib/format.js";
import { paint, ui } from "../lib/state.js";
import { banners } from "./chrome.js";
import { usageLine } from "./floor.js";
import { select } from "./parts.js";

export async function settingsView() {
  const status = await api("/status");
  ui.status = status;
  paint([status.policy, status.check, status.agent, status.usage, status.isolation, status.setup, status.paused], () => {
    const save = (patch) => attempt(() => api("/settings", patch), "Saved");
    const policy = status.policy;
    const gate = (label, control, note) => h("div", { class: "field" }, h("label", {}, label), control, note ? h("p", { class: "muted", style: "margin:4px 0 0;font-size:13px" }, note) : null);
    return [
      h("div", { class: "head" }, h("div", {}, h("h1", {}, "Settings"),
        h("p", {}, "Changes here apply at once and are kept in the ledger. The defaults come from .jaiph/factory/factory.json."))),
      banners(),
      h("div", { class: "grid cols-2" },
        h("div", { class: "stack" },
          h("section", { class: "panel" }, h("h2", {}, "Check command"),
            h("p", { class: "muted" }, "The command that must pass before a patch is reviewed or merged. The factory builds nothing without one."),
            h("form", { class: "row", onsubmit: (event) => { event.preventDefault(); save({ check: event.target.check.value }); } },
              h("input", { type: "text", name: "check", class: "mono", "data-keep": "check", value: status.check, placeholder: "npm ci && npm test", "aria-label": "Check command", style: "flex:1;min-width:0" }),
              h("button", { type: "submit" }, "Save"))),
          h("section", { class: "panel" }, h("h2", {}, "Gates"),
            gate("Plans need your approval",
              select(policy.plan_approval, [["always", "Always"], ["risky", "When risk is medium or high"], ["never", "Never"]], (value) => save({ policy: { plan_approval: value } }))),
            gate("Merging without you",
              select(policy.auto_merge, [["low", "Low-risk patches the agent recommends"], ["off", "Never: I review every patch"]], (value) => save({ policy: { auto_merge: value } })),
              ["A patch merges without you only when every guardrail passes. ", h("a", { href: "#/help" }, "What are the guardrails?")]),
            gate("Largest patch merged without you (changed lines)",
              select(policy.auto_merge_max_lines, [50, 100, 200, 400, 800].map((n) => [String(n), String(n)]), (value) => save({ policy: { auto_merge_max_lines: Number(value) } }))),
            gate("Audit findings",
              select(policy.proposals, [["manual", "Wait for me to accept each one"], ["auto", "Queue critical and high automatically"]], (value) => save({ policy: { proposals: value } }))),
            gate("Hold agent work when Claude usage is above",
              select(policy.usage_gate ? policy.usage_threshold : "off", [["off", "Never hold"], ...[70, 80, 90, 95].map((n) => [String(n), `${n}%`])],
                (value) => save({ policy: value === "off" ? { usage_gate: false } : { usage_gate: true, usage_threshold: Number(value) } }))),
            gate("Agent runs per 24 hours",
              select(policy.max_runs_per_day, [10, 20, 40, 80, 160].map((n) => [String(n), String(n)]), (value) => save({ policy: { max_runs_per_day: Number(value) } }))))),
        h("div", { class: "stack" },
          h("section", { class: "panel" }, h("h2", {}, "Where agents run"),
            h("dl", { class: "facts" },
              h("dt", {}, "Isolation"), h("dd", {}, status.isolation === "docker"
                ? [chip("sandboxed", "ok"), " A container that sees the repository read-only."]
                : [chip("no sandbox", "you"), " Agents run as you on this machine. Start with --isolation docker to sandbox them."]),
              h("dt", {}, "Agent"), h("dd", {},
                status.demo ? "deterministic demo agent" : status.agent ? (status.agent.ok ? chip(`answered ${ago(status.agent.at)}`, "ok") : chip("not reachable", "bad")) : "not tested yet", " ",
                h("button", { class: "small", onclick: () => attempt(() => api("/agent-ping", {}), "Asked the agent to answer") }, "Test")),
              status.agent && !status.agent.ok ? [h("dt", {}, ""), h("dd", { class: "mono" }, status.agent.detail)] : null,
              h("dt", {}, "Claude usage"), h("dd", {}, usageLine(status.usage), " ",
                h("button", { class: "small", onclick: () => attempt(() => api("/usage-probe", {}), "Reading usage") }, "Check now")))),
          h("section", { class: "panel" }, h("h2", {}, "Where things are"),
            h("dl", { class: "facts" },
              h("dt", {}, "Repository"), h("dd", { class: "mono" }, status.clone.workspace),
              h("dt", {}, "Branch"), h("dd", { class: "mono" }, status.base_branch),
              h("dt", {}, "Factory's clone"), h("dd", { class: "mono" }, status.clone.path),
              h("dt", {}, "Ledger"), h("dd", { class: "mono" }, status.ledger),
              h("dt", {}, "Drop folder"), h("dd", { class: "mono" }, status.drop_folder),
              h("dt", {}, "Config"), h("dd", { class: "mono" }, status.config_file))))),
    ];
  });
}
