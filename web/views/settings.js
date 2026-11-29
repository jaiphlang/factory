// Settings: the check command, landing without you, and where the factory runs.

import { api, attempt } from "../lib/api.js";
import { ANGLES, currentTheme, resetBackground, saveBackground, savedBackground } from "../lib/background.js";
import { fieldError, h, toast } from "../lib/dom.js";
import { ago, chip } from "../lib/format.js";
import { paint, ui } from "../lib/state.js";
import { banners, pauseControl, toggleTheme } from "./chrome.js";
import { calibrationPanel, healthPanel, usagePanel } from "./stats.js";
import { imageControl, saveSetting, select, slider } from "./parts.js";

// These preselect Save to this machine. Every other edited value preselects the repository.
const MACHINE = new Set(["max_agents", "max_parallel_builds", "stall_minutes", "max_runs_per_day", "usage_gate", "worker_image"]);

const machineSource = (status, key) => ((status.overrides ?? []).includes(key) ? "This machine" : "Repository");

function fieldOf(node) {
  for (let n = node; n; n = n.parentElement || n.parent) {
    if (String(n.className || "").split(/\s+/).includes("field")) return n;
  }
  return null;
}

function chosenWhere(node, fallback) {
  const value = fieldOf(node)?.querySelector?.("[data-save-to]")?.value;
  return value === "machine" || value === "repository" ? value : fallback;
}

function withWhere(patch, node, fallback) {
  return chosenWhere(node, fallback) === "machine" ? { ...patch, where: "machine" } : patch;
}

function savePicker(key) {
  const where = MACHINE.has(key.startsWith("policy.") ? key.slice(7) : key) ? "machine" : "repository";
  const node = select(where, [["machine", "This machine"], ["repository", "Repository"]], () => {});
  node.value = where;
  node.setAttribute("data-save-to", key);
  node.setAttribute("aria-label", "Save to");
  return node;
}

function rowTools(status, key, save) {
  const reset = h("button", { type: "button", class: "small", "aria-label": "Reset to the repository default", onclick: () => save({ reset: key }, reset) }, "Reset");
  return h("div", { class: "row" }, h("span", { class: "muted" }, "Save to"), savePicker(key), reset);
}

export async function settingsView() {
  const status = await api("/status");
  ui.status = status;
  paint([status.policy, status.overrides, status.policy_sources, status.policy_notes, status.policy_held, status.policy_stale, status.agents, status.check, status.agent, status.usage, status.budget, status.isolation, status.worker_image, status.worker_image_saved, status.worker_image_next, status.restartable, status.setup, status.paused, status.health, status.calibration, status.worker_remote, status.flows, status.update], () => {
    const save = (patch, field) => saveSetting(patch, field);
    const policy = status.policy;
    const flows = status.flows || ".jaiph/factory/flows";
    const gate = (label, control, note, key) => h("div", { class: "field" },
      h("label", {}, label, key ? h("span", { class: "muted" }, ` (${machineSource(status, key)})`) : null),
      control, key ? rowTools(status, key, save) : null, note ? h("p", { class: "muted hint" }, note) : null);
    return [
      h("div", { class: "head" }, h("div", {},
        h("p", {}, "Each value comes from this machine or the repository. Saving here applies at once. Saving to the repository changes the shared default.")),
        pauseControl(status.paused)),
      banners(),
      h("div", { class: "grid cols-2" },
        h("div", { class: "stack" },
          h("section", { class: "panel" }, h("h2", {}, "Check command"),
            h("div", { class: "field" },
              h("label", {}, "Check command", h("span", { class: "muted" }, ` (${machineSource(status, "check")})`)),
              h("form", { class: "row", onsubmit: (event) => { event.preventDefault(); save(withWhere({ check: event.target.check.value }, event.target.check, "repository"), event.target.check); } },
                h("input", { type: "text", name: "check", class: "mono grow", "data-keep": "check", value: status.check, placeholder: "npm ci && npm test", "aria-label": "Check command" }),
                h("button", { type: "submit" }, "Save")),
              rowTools(status, "check", save))),
          mergePanel(policy, gate, save, status),
          // Six rows: minutes before a stall is a per-machine limit and belongs with the others.
          h("section", { class: "panel" }, h("h2", {}, "Agents and limits"),
              gate("Before starting agent work",
                select(policy.usage_gate ? "on" : "off", [["on", "Check agent capacity"], ["off", "Do not check"]],
                  (value, field) => save(withWhere({ policy: { usage_gate: value === "on" } }, field, "machine"), field)),
                ["Which agents run which work, and up to what usage, is set in ", h("a", { href: `#/flows/${flows}/lib/agents.jh` }, `${flows}/lib/agents.jh`), "."],
                "policy.usage_gate"),
              agentsField(status.agents, gate, save),
              gate("Builds at the same time",
                slider(Math.min(Math.max(policy.max_parallel_builds, 1), 10), (value, field) => save(withWhere({ policy: { max_parallel_builds: value } }, field, "machine"), field), { min: 1, max: 10, label: "Builds at the same time" }),
                status.agents?.builds_warning ? null : "Checks stay one at a time",
                "policy.max_parallel_builds"),
              status.agents?.builds_warning ? h("p", { class: "field-warn", role: "status" }, status.agents?.builds_warning) : null,
              gate("Times a rejected patch goes back to build",
                select(policy.max_review_fixes, [0, 1, 2, 3, 5].map((n) => [String(n), String(n)]), (value, field) => save(withWhere({ policy: { max_review_fixes: Number(value) } }, field, "repository"), field)),
                null, "policy.max_review_fixes"),
              gate("Agent runs per 24 hours",
                h("input", { type: "number", min: "1", step: "1", class: "mono", "data-keep": "max-runs", value: policy.max_runs_per_day, "aria-label": "Agent runs per 24 hours",
                  onchange: (event) => { if (event.target.value !== "") save(withWhere({ policy: { max_runs_per_day: Number(event.target.value) } }, event.target, "machine"), event.target); } }),
                null, "policy.max_runs_per_day"),
              gate("Minutes before a stall",
                h("input", { type: "number", min: "1", step: "1", class: "mono", "data-keep": "stall-minutes", value: policy.stall_minutes ?? 60, "aria-label": "Minutes before a stall",
                  onchange: (event) => { if (event.target.value !== "") save(withWhere({ policy: { stall_minutes: Number(event.target.value) } }, event.target, "machine"), event.target); } }),
                "Flags a quiet run for Dr. Watson", "policy.stall_minutes"))),
        h("div", { class: "stack" },
          h("section", { class: "panel" }, h("h2", {}, "Where agents run"),
            h("dl", { class: "facts" },
              h("dt", {}, "Isolation"), h("dd", {}, isolationText(status)),
              status.worker_remote ? remoteRows(status.worker_remote) : null,
              status.isolation === "docker"
                ? [h("dt", {}, "Worker image"), h("dd", {}, workerImageRow(status, save))]
                : null,
              h("dt", {}, "Agent"), h("dd", {},
                status.demo ? "deterministic demo agent" : status.agent ? (status.agent.ok ? chip(`answered ${ago(status.agent.at)}`, "ok") : chip("not reachable", "bad")) : "not tested yet", " ",
                h("button", { class: "small", onclick: () => attempt(() => api("/agent-ping", {}), "Asked the agent to answer") }, "Test")),
              status.agent && !status.agent.ok ? [h("dt", {}, ""), h("dd", { class: "mono" }, status.agent.detail)] : null,
              status.code ? [h("dt", {}, "Running code"), h("dd", { class: "mono" }, `${short(status.code.running)} · workflows ${short(status.code.workflows)}`)] : null),
            h("p", { class: "muted hint" }, "Choose at launch with --isolation or FACTORY_ISOLATION; SSH workers are experimental")),
          fold("Health", healthPanel(status)),
          fold("Usage", usagePanel(status)),
          appearancePanel(gate),
          h("section", { class: "panel" },
            h("details", { class: "more" }, h("summary", {}, "Where things are"),
              h("dl", { class: "facts" },
                h("dt", {}, "Repository"), h("dd", { class: "mono" }, status.clone.workspace),
                h("dt", {}, "Branch"), h("dd", { class: "mono" }, status.base_branch),
                h("dt", {}, "Factory copy"), h("dd", { class: "mono" }, status.clone.path),
                h("dt", {}, "Ledger"), h("dd", { class: "mono" }, status.ledger),
                h("dt", {}, "Drop folder"), h("dd", { class: "mono" }, status.drop_folder),
                h("dt", {}, "Config"), h("dd", { class: "mono" }, status.config_file)))))),
    ];
  });
}

// Closed by default on Settings only; Floor keeps usagePanel open.
function fold(label, panel) {
  return panel ? h("details", { class: "more" }, h("summary", {}, label), panel) : null;
}

const short = (sha) => String(sha).slice(0, 7);

function isolationText(status) {
  const host = status.worker_remote?.host;
  if (status.isolation === "docker") return `Agents run in a container${host ? ` on ${host}` : ""} with the repository mounted read-only.`;
  return host ? `Agents run on ${host} as its ssh user, with no sandbox.` : "Agents run as you, with no sandbox.";
}

// The remote worker (worker_host in factory.json): where it is, and its host
// key. A key on offer waits for you to compare it and accept it.
function remoteRows(remote) {
  const offered = remote.key.offered;
  const key = offered
    ? [h("span", { class: "mono" }, offered), " ", h("button", { class: "small", onclick: () => acceptKey(remote.host, offered) }, "Accept")]
    : remote.key.accepted ? [h("span", { class: "mono" }, remote.key.accepted), " ", chip("accepted", "ok")] : "Not read yet";
  return [
    h("dt", {}, "Worker host"), h("dd", {}, h("span", { class: "mono" }, remote.host), remote.ssh.length ? h("span", { class: "muted mono" }, ` ssh ${remote.ssh.join(" ")}`) : null),
    remote.settings_error ? [h("dt", {}, ""), h("dd", { class: "field-warn", role: "status" }, remote.settings_error)] : null,
    h("dt", {}, "Host key"), h("dd", {}, key),
  ];
}

function acceptKey(host, fingerprint) {
  if (!confirm(`Accept the host key ${fingerprint} for ${host}? Accept it only when it matches the fingerprint the host itself shows.`)) return;
  attempt(() => api("/worker/trust", { fingerprint }), "Host key accepted");
}

// The agent slots: max_agents as saved, what is in effect, and why the two
// differ (FACTORY_MAX_CONCURRENT, or a change waiting for a restart).
export function agentsField(agents, gate, save) {
  if (!agents) return null;
  return gate("Agents at the same time",
    h("input", { type: "number", min: "1", step: "1", class: "mono", "data-keep": `max-agents:${agents.saved}`, value: agents.saved, "aria-label": "Agents at the same time",
      onchange: (event) => { if (event.target.value !== "") save(withWhere({ policy: { max_agents: Number(event.target.value) } }, event.target, "machine"), event.target); } }),
    [agents.text, agents.note ? h("br") : null, agents.note],
    "policy.max_agents");
}

// Landing without you, risk, size and the three score thresholds in one panel.
// The scores save together with one button: rebuilding below a quality is
// only valid up to the minimum quality, so a pair of changes that is valid
// together saves whichever order you set it in. Risk still saves on change.
// A child labels each merge value parent or own (server/factory/tighten.mjs).
function mergePanel(policy, gate, save, status) {
  const origin = status.policy_sources ? status : null;
  const sourceOf = (key) => {
    if (!origin?.policy_sources) return "";
    if (origin.policy_held && key !== "auto_land") return "";
    const source = origin.policy_sources[key];
    return source ? ` · ${source}` : "";
  };
  const marked = (key, label, control, note) => h("div", { class: "field" },
    h("label", {}, label, sourceOf(key) ? h("span", { class: "muted" }, sourceOf(key)) : null, h("span", { class: "muted" }, ` (${machineSource(status, `policy.${key}`)})`)),
    control,
    rowTools(status, `policy.${key}`, save),
    note ? h("p", { class: "muted hint" }, note) : null,
    origin?.policy_notes?.[key] ? h("p", { class: "field-warn", role: "status" }, origin.policy_notes[key]) : null);
  const score = (name, label) => slider(policy[name], null, { label, name, keep: `score:${name}:${policy[name]}` });
  const submit = (event) => {
    event.preventDefault();
    const form = event.target;
    const names = ["min_confidence", "min_quality", "rebuild_below_quality"];
    const groups = { machine: {}, repository: {} };
    for (const name of names) {
      const input = form.querySelector(`[name="${name}"]`);
      groups[chosenWhere(input, "repository")][name] = Number(input.value);
    }
    const field = form.querySelector('[name="rebuild_below_quality"]');
    if (Object.keys(groups.repository).length) save({ policy: groups.repository }, field);
    if (Object.keys(groups.machine).length) save({ policy: groups.machine, where: "machine" }, field);
  };
  const lines = [50, 100, 200, 400, 800];
  if (!lines.includes(policy.auto_land_max_lines)) lines.push(policy.auto_land_max_lines);
  lines.sort((a, b) => a - b);
  const paths = policy.sensitive_paths ?? [];
  return h("section", { class: "panel" }, h("h2", {}, "Landing without you"),
    origin?.policy_stale ? h("p", { class: "field-warn", role: "status" }, "Parent did not answer; its last policy still applies") : null,
    marked("auto_land", "Landing without you",
      select(policy.auto_land, [["low", "Patches the agent recommends, up to the risk threshold"], ["off", "Never: I review every patch"]],
        (value, field) => save(withWhere({ policy: { auto_land: value } }, field, "repository"), field)),
      ["A patch lands without you only when every guardrail passes. ", h("a", { href: "#/help" }, "What are the guardrails?")]),
    marked("risk_threshold", "Highest risk accepted without you (1-10)",
      slider(policy.risk_threshold, (value, field) => save(withWhere({ policy: { risk_threshold: value } }, field, "repository"), field)),
      "Plans and patches above it wait for you. 0 reviews everything; 10 reviews nothing."),
    marked("auto_land_max_lines", "Largest patch landed without you (changed lines)",
      select(policy.auto_land_max_lines, lines.map((n) => [String(n), String(n)]),
        (value, field) => save(withWhere({ policy: { auto_land_max_lines: Number(value) } }, field, "repository"), field))),
    origin && !origin.policy_held ? marked("sensitive_paths", "Sensitive paths",
      h("p", { class: "mono" }, paths.length ? paths.join(", ") : "none")) : null,
    h("form", { onsubmit: submit },
      gate("Lowest confidence landed without you", score("min_confidence", "Lowest confidence landed without you"),
        "The builder's 1-10 score of its own patch", "policy.min_confidence"),
      gate("Lowest quality landed without you", score("min_quality", "Lowest quality landed without you"),
        "The reviewer's 1-10 score of the patch", "policy.min_quality"),
      gate("Build again below quality", score("rebuild_below_quality", "Build again below quality"),
        "Counts toward the times a rejected patch goes back to build", "policy.rebuild_below_quality"),
      h("div", { class: "row" }, h("button", { type: "submit" }, "Save"), h("a", { href: "#/help" }, "What do the scores mean?"))),
    calibrationPanel(status.calibration));
}

// The image agents run in under Docker. This run keeps the image it started
// with, so a change waits for a restart. The input is keyed by the next
// start's image: after a save or reset it shows that value.
function workerImageRow(status, save) {
  const input = h("input", { type: "text", name: "worker_image", class: "mono grow", spellcheck: "false", "data-keep": `worker-image:${status.worker_image_next}`, value: status.worker_image_next, "aria-label": "Worker image" });
  const submit = (event) => {
    event.preventDefault();
    const value = input.value.trim();
    if (value) save(withWhere({ worker_image: value }, input, "machine"), input);
    else fieldError(input, "Enter an image such as registry/name:tag");
  };
  return h("div", { class: "field" },
    h("span", { class: "muted" }, `(${machineSource(status, "worker_image")})`),
    h("form", { class: "row", onsubmit: submit }, input, h("button", { type: "submit" }, "Save")),
    rowTools(status, "worker_image", save),
    h("p", { class: "muted hint" }, "This setting, else FACTORY_WORKER_IMAGE, else jaiph-factory/worker:latest; applies on restart"),
    // One banner at a time: the update banner (above) restarts the factory too.
    status.worker_image_next !== status.worker_image && !status.update
      ? h("div", { class: "banner", role: "status" }, `Agents use ${status.worker_image} until the factory restarts. `,
          status.restartable
            ? h("button", { class: "small", onclick: restartFactory }, "Restart")
            : "Restart it yourself: it was not started by bin/factory or a supervisor that restarts it.")
      : null);
}

// The launcher starts the factory again; until then the page keeps what it showed.
function restartFactory() {
  if (!confirm("Restart the factory? Runs in progress stop and go back in line; an interrupted landing waits for you.")) return;
  attempt(() => api("/restart", {}), "Restarting the factory");
}

// Colour theme and page background: client-side only, kept in this browser.
// The defaults are the stylesheet's uchu gradient (--bg-from, --bg-to) as hex, which a colour input needs:
// light uchu gray 1 to gray 9, dark uchu yin 9 to yin 8.
const DEFAULT_BACKGROUND = {
  light: { from: "#f0f0f2", to: "#757779", angle: 135 },
  dark: { from: "#202225", to: "#383b3d", angle: 135 },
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
  return h("section", { class: "panel" },
    h("details", { class: "more" }, h("summary", {}, `Appearance (${theme})`),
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
      } }, "Reset to default")));
}
