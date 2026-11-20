// Settings: the check command, the gates, where the factory runs, the
// related repositories agents can read, and the child factories issues can
// be delegated to.

import { Unauthorized, api, attempt, awaitSave } from "../lib/api.js";
import { ANGLES, currentTheme, resetBackground, saveBackground, savedBackground } from "../lib/background.js";
import { clearFieldError, emptyState, fieldError, h, toast } from "../lib/dom.js";
import { ago, chip } from "../lib/format.js";
import { hooks, paint, ui } from "../lib/state.js";
import { banners, pauseControl, toggleTheme } from "./chrome.js";
import { capacityBlock } from "./floor.js";
import { imageControl, select, slider } from "./parts.js";

// Saves a setting into factory.json (a commit to the factory's clone); a
// failure stays under the control that was changed, and what the person
// typed stays in it.
async function saveSetting(patch, field) {
  clearFieldError(field);
  try {
    const { run_id: runId } = await api("/settings", patch);
    const record = runId ? await awaitSave(runId) : { status: "succeeded" };
    if (record.status !== "succeeded") throw new Error(`not saved: ${String(record.error ?? record.status).split("\n")[0]}`);
    toast("Saved to factory.json");
    await hooks.refresh(true);
  } catch (error) {
    if (error instanceof Unauthorized) hooks.login();
    else fieldError(field, error.message);
  }
}

export async function settingsView() {
  const status = await api("/status");
  ui.status = status;
  paint([status.policy, status.check, status.agent, status.usage, status.budget, status.isolation, status.worker_image, status.worker_image_saved, status.worker_image_next, status.restartable, status.setup, status.paused, status.context, status.children], () => {
    const save = (patch, field) => saveSetting(patch, field);
    const policy = status.policy;
    const gate = (label, control, note) => h("div", { class: "field" }, h("label", {}, label), control, note ? h("p", { class: "muted hint" }, note) : null);
    return [
      h("div", { class: "head" }, h("div", {}, h("h1", {}, "Settings"),
        h("p", {}, "Changes are saved to .jaiph/factory/factory.json as commits in the factory's clone, and apply at once.")),
        pauseControl(status.paused)),
      banners(),
      h("div", { class: "grid cols-2" },
        h("div", { class: "stack" },
          h("section", { class: "panel" }, h("h2", {}, "Check command"),
            h("form", { class: "row", onsubmit: (event) => { event.preventDefault(); save({ check: event.target.check.value }, event.target.check); } },
              h("input", { type: "text", name: "check", class: "mono grow", "data-keep": "check", value: status.check, placeholder: "npm ci && npm test", "aria-label": "Check command" }),
              h("button", { type: "submit" }, "Save"))),
          h("section", { class: "panel" }, h("h2", {}, "Gates"),
            gate("Highest risk accepted without you (1-10)",
              slider(policy.risk_threshold, (value, field) => save({ policy: { risk_threshold: value } }, field)),
              "Plans and patches above it wait for you. 0 reviews everything; 10 reviews nothing."),
            gate("Merging without you",
              select(policy.auto_merge, [["low", "Patches the agent recommends, up to the risk threshold"], ["off", "Never: I review every patch"]], (value, field) => save({ policy: { auto_merge: value } }, field)),
              ["A patch merges without you only when every guardrail passes. ", h("a", { href: "#/help" }, "What are the guardrails?")]),
            gate("Largest patch merged without you (changed lines)",
              select(policy.auto_merge_max_lines, [50, 100, 200, 400, 800].map((n) => [String(n), String(n)]), (value, field) => save({ policy: { auto_merge_max_lines: Number(value) } }, field))),
            gate("Audit findings",
              select(policy.proposals, [["manual", "Wait for me to accept each one"], ["auto", "Queue critical and high automatically"]], (value, field) => save({ policy: { proposals: value } }, field))),
            h("details", { class: "more" }, h("summary", {}, "Usage and run limits"),
              gate("Before starting agent work",
                select(policy.usage_gate ? "on" : "off", [["on", "Check agent capacity"], ["off", "Do not check"]],
                  (value, field) => save({ policy: { usage_gate: value === "on" } }, field)),
                ["Which agents run which work, and up to what usage, is set in ", h("a", { href: "#/flows/.jaiph/factory/flows/agents.jh" }, "agents.jh"), "."]),
              gate("Builds at the same time",
                select(policy.max_parallel_builds, [1, 2, 3, 4].map((n) => [String(n), String(n)]), (value, field) => save({ policy: { max_parallel_builds: Number(value) } }, field)),
                "Merging stays one at a time."),
              gate("Times a rejected patch goes back to build",
                select(policy.max_review_fixes, [0, 1, 2, 3, 5].map((n) => [String(n), String(n)]), (value, field) => save({ policy: { max_review_fixes: Number(value) } }, field))),
              gate("Agent runs per 24 hours",
                h("input", { type: "number", min: "1", step: "1", class: "mono", "data-keep": "max-runs", value: policy.max_runs_per_day, "aria-label": "Agent runs per 24 hours",
                  onchange: (event) => { if (event.target.value !== "") save({ policy: { max_runs_per_day: Number(event.target.value) } }, event.target); } }))))),
        h("div", { class: "stack" },
          h("section", { class: "panel" }, h("h2", {}, "Usage"),
            h("dl", { class: "facts" },
              h("dt", {}, "Agent runs"), h("dd", {}, `${status.budget.used} of ${status.budget.limit} in the last 24 hours`),
              h("dt", {}, "Capacity"), h("dd", {}, capacityBlock(status.usage)))),
          h("section", { class: "panel" }, h("h2", {}, "Where agents run"),
            h("dl", { class: "facts" },
              h("dt", {}, "Isolation"), h("dd", {}, status.isolation === "docker"
                ? "Agents run in a container with the repository mounted read-only."
                : "Agents run as you, with no sandbox."),
              status.isolation === "docker"
                ? [h("dt", {}, "Worker image"), h("dd", {}, workerImageRow(status, save))]
                : null,
              h("dt", {}, "Agent"), h("dd", {},
                status.demo ? "deterministic demo agent" : status.agent ? (status.agent.ok ? chip(`answered ${ago(status.agent.at)}`, "ok") : chip("not reachable", "bad")) : "not tested yet", " ",
                h("button", { class: "small", onclick: () => attempt(() => api("/agent-ping", {}), "Asked the agent to answer") }, "Test")),
              status.agent && !status.agent.ok ? [h("dt", {}, ""), h("dd", { class: "mono" }, status.agent.detail)] : null),
            h("p", { class: "muted hint" }, "Choose at launch with --isolation or FACTORY_ISOLATION")),
          relatedPanel(status),
          childrenPanel(status, save, gate),
          appearancePanel(gate),
          h("details", { class: "panel more" }, h("summary", {}, "Where things are"),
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

// The image agents run in under Docker. Saved in factory.json; this run keeps
// the image it started with, so a change waits for a restart. The input is
// keyed by the next start's image: after a save or reset lands it shows the
// new value instead of what was typed before.
function workerImageRow(status, save) {
  const input = h("input", { type: "text", name: "worker_image", class: "mono grow", spellcheck: "false", "data-keep": `worker-image:${status.worker_image_next}`, value: status.worker_image_next, "aria-label": "Worker image" });
  const submit = (event) => {
    event.preventDefault();
    const value = input.value.trim();
    if (value) save({ worker_image: value }, input);
    else fieldError(input, "Enter an image such as registry/name:tag");
  };
  return [
    h("form", { class: "row", onsubmit: submit }, input,
      h("button", { type: "submit" }, "Save"),
      status.worker_image_saved
        ? h("button", { type: "button", class: "small", title: "Use FACTORY_WORKER_IMAGE or the default", onclick: () => save({ worker_image: null }, input) }, "Reset")
        : null),
    h("p", { class: "muted hint" }, "This setting, else FACTORY_WORKER_IMAGE, else jaiph-factory/worker:latest; applies on restart"),
    status.worker_image_next !== status.worker_image
      ? h("div", { class: "banner", role: "status" }, `Agents use ${status.worker_image} until the factory restarts. `,
          status.restartable
            ? h("button", { class: "small", onclick: restartFactory }, "Restart")
            : "Restart it yourself: it was not started by bin/factory or a supervisor that restarts it.")
      : null,
  ];
}

// The launcher starts the factory again; until then the page keeps what it showed.
function restartFactory() {
  if (!confirm("Restart the factory? Runs in progress stop and go back in line; an interrupted landing waits for you.")) return;
  attempt(() => api("/restart", {}), "Restarting the factory");
}

// Other repositories agents may read but never change.
function relatedPanel(status) {
  const repos = status.context;
  const syncing = repos.some((entry) => entry.syncing);
  return h("section", { class: "panel" },
    h("div", { class: "row between heading" }, h("h2", {}, "Related repositories"),
      repos.length ? h("button", { class: "small", disabled: syncing, onclick: () => attempt(() => api("/context/sync", {}), "Refreshing") },
        syncing ? "Refreshing…" : "Refresh now") : null),
    repos.length
      ? h("dl", { class: "facts" }, repos.map((entry) => [
          h("dt", {}, entry.name),
          h("dd", {},
            entry.error ? chip("failed", "bad") : entry.commit ? chip(`${entry.branch} ${entry.commit.slice(0, 8)}`, "ok") : chip(entry.syncing ? "cloning" : "not checked out", entry.syncing ? "run" : ""),
            entry.synced_at ? h("span", { class: "muted" }, ` refreshed ${ago(entry.synced_at)}`) : null,
            h("div", { class: "mono muted caption wrap" }, entry.source, " → ", entry.seen_at),
            entry.error ? h("div", { class: "muted caption wrap" }, entry.error) : null),
        ]))
      : emptyState("No related repositories."),
    h("details", { class: "more" }, h("summary", {}, "How to add one"),
      h("p", { class: "muted hint" }, "Agents read these but cannot change them. List them under \"context\" in .jaiph/factory/factory.json (a \"path\" or a git \"url\", optional \"branch\") and restart. They refresh every 15 minutes.")));
}

// Child factories this one can delegate issues to. A token is never shown.
function childrenPanel(status, save, gate) {
  const children = status.children ?? [];
  const add = async (event) => {
    event.preventDefault();
    const form = event.target;
    const id = form.child_id.value.trim();
    const had = (ui.status.children ?? []).some((child) => child.id === id);
    await save({ add_child: { id, url: form.child_url.value, token: form.child_token.value } }, form.child_id);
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
              ? h("button", { class: "small", onclick: (event) => save({ remove_child: child.id }, event.target) }, "Remove")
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

// Colour theme and page background: client-side only, kept in this browser.
const DEFAULT_BACKGROUND = {
  light: { from: "#6b7280", to: "#fefefe", angle: 135 },
  dark: { from: "#0d1117", to: "#1c2733", angle: 135 },
};

function appearancePanel(gate) {
  const theme = currentTheme();
  const fallback = DEFAULT_BACKGROUND[theme];
  const current = savedBackground(theme) ?? fallback;
  const preview = h("div", { class: "preview", "aria-hidden": "true" });
  const from = h("input", { type: "color", value: current.from, "aria-label": "Start colour" });
  const to = h("input", { type: "color", value: current.to, "aria-label": "End colour" });
  const angles = ANGLES.includes(current.angle) ? ANGLES : [...ANGLES, current.angle];
  const angle = select(String(current.angle), angles.map((n) => [String(n), `${n}°`]), () => change());
  const paintPreview = () => preview.style.setProperty("background", `linear-gradient(${angle.value}deg, ${from.value}, ${to.value})`);
  const change = () => {
    saveBackground({ from: from.value, to: to.value, angle: Number(angle.value) }, theme);
    paintPreview();
    toast("Saved");
  };
  from.addEventListener("input", change);
  to.addEventListener("input", change);
  paintPreview();
  return h("section", { class: "panel" }, h("h2", {}, `Appearance (${theme})`),
    gate("Theme", select(theme, [["light", "Light"], ["dark", "Dark"]], (value) => {
      toggleTheme(value);
      toast("Saved");
    })),
    gate("Background start", from), gate("Background end", to), gate("Angle", angle), preview,
    imageControl(gate),
    h("button", { class: "small", onclick: () => {
      resetBackground(theme);
      from.value = fallback.from; to.value = fallback.to; angle.value = String(fallback.angle);
      paintPreview();
      toast("Saved");
    } }, "Reset to default"));
}
