// The frame around every page: the top bar, the banners that say why the
// factory is not moving, and the login form.

import { api, attempt, Unauthorized } from "../lib/api.js";
import { h, toast } from "../lib/dom.js";
import { chip, until } from "../lib/format.js";
import { forgetSignature, hooks, route, ui, view } from "../lib/state.js";
import { GO_KEYS, LINKS, underlineKey } from "../lib/shortcuts.js";
import { commandButton, keyAttrs } from "./parts.js";

// Pages that belong under another entry in the navigation.
const PARENT = { issue: "issues", run: "runs" };

function toggleTheme() {
  const dark = document.documentElement.getAttribute("data-theme") !== "dark";
  if (dark) document.documentElement.setAttribute("data-theme", "dark");
  else document.documentElement.removeAttribute("data-theme");
  try {
    localStorage.setItem("jaiph-theme", dark ? "dark" : "light");
  } catch {
    // Storage can be blocked; the theme still changes for this visit.
  }
  hooks.refresh(true);
}

function navLabel(label, key) {
  const [before, letter, after] = underlineKey(label, key);
  return letter ? [before, h("u", { class: "nav-key" }, letter), after] : [label];
}

export function renderChrome() {
  const status = ui.status;
  if (!status) return;
  document.getElementById("project").textContent = status.project;
  document.title = `${status.needs_you.length ? `(${status.needs_you.length}) ` : ""}${status.project} · Jaiph Factory`;
  const current = PARENT[route().name] ?? route().name;
  const badge = (name) => {
    if (name === "issues" && status.needs_you.length) return h("span", { class: "count", title: "waiting for you" }, status.needs_you.length);
    if (name === "floor" && status.in_flight.length) return chip(String(status.in_flight.length), "run", true);
    return null;
  };
  document.getElementById("nav").replaceChildren(...LINKS.map(([name, label]) =>
    h("a", { href: `#/${name === "floor" ? "" : name}`, "aria-current": current === name ? "page" : null, ...keyAttrs(`go-${name}`, label) }, h("span", {}, ...navLabel(label, GO_KEYS[name])), badge(name))));

  const dark = document.documentElement.getAttribute("data-theme") === "dark";
  document.getElementById("top-side").replaceChildren(...[
    status.demo ? chip("demo agent", "agent") : null,
    h("a", { href: "#/settings", title: status.isolation === "docker" ? "Agents run in a container that sees the repository read-only" : "Agents run on this machine with no sandbox" },
      chip(status.isolation === "docker" ? "sandboxed" : "no sandbox", status.isolation === "docker" ? "ok" : "you")),
    commandButton({ class: "small", onclick: () => hooks.commands.find((command) => command.id === "palette")?.run() }, "Search", "palette"),
    h("button", { class: "small icon-button", title: dark ? "Switch to light mode" : "Switch to dark mode", "aria-label": "Switch colour theme", onclick: toggleTheme }, dark ? "☀" : "☾"),
    h("button", { class: `small ${status.paused ? "go" : ""}`, onclick: () => attempt(() => api("/pause", { paused: !status.paused }), status.paused ? "Factory resumed" : "Factory paused") },
      status.paused ? "Resume" : "Pause"),
  ].filter(Boolean));
}

// Everything that stops the factory from starting work, said once, on top.
export function banners() {
  const status = ui.status;
  const out = [];
  if (status.paused) out.push(h("div", { class: "banner" }, "The factory is paused. Runs in flight finish; nothing new starts until you resume."));
  for (const item of status.setup) out.push(h("div", { class: "banner" }, item.text, " ", h("a", { href: "#/settings" }, "Open settings")));
  if (status.usage.state === "holding") {
    const resets = status.usage.last.readings?.claude?.session_resets;
    out.push(h("div", { class: "banner" }, `Waiting for agent capacity: ${status.usage.last.why || "no agent can take work"}. Runs in flight finish; no new agent work starts.`,
      status.usage.next_check_at ? ` Next check ${until(status.usage.next_check_at)}.` : "",
      resets ? ` Claude's session resets ${resets}.` : "", " ",
      h("button", { class: "small", disabled: status.usage.probing, onclick: () => attempt(() => api("/usage-probe", {}), "Checking agent capacity") },
        status.usage.probing ? "Checking…" : "Check now")));
  }
  if (status.budget.exhausted) out.push(h("div", { class: "banner" }, `Today's budget of ${status.budget.limit} agent runs is used up. Work resumes as older runs age out of the 24-hour window.`));
  if (status.clone.sync_error) {
    out.push(h("div", { class: "banner bad" }, `The factory's clone could not take the new commits from your ${status.base_branch}: ${status.clone.sync_error} Merging and landing wait until this is fixed. `,
      h("button", { class: "small", onclick: () => attempt(() => api("/clone/sync", {}), "Trying the sync again") }, "Try again")));
  }
  if (status.last_error) out.push(h("div", { class: "banner bad" }, `Last tick failed: ${status.last_error}`));
  return out;
}

export function showLogin() {
  forgetSignature();
  view.replaceChildren(h("form", { class: "panel login", onsubmit: async (event) => {
    event.preventDefault();
    try {
      await api("/login", { token: event.target.token.value });
      hooks.refresh(true);
    } catch (error) {
      toast(error instanceof Unauthorized ? "Wrong token" : error.message, true);
    }
  } },
    h("h2", {}, "Factory token"),
    h("p", { class: "muted" }, "This factory requires the token it was started with (FACTORY_TOKEN)."),
    h("input", { type: "password", name: "token", autocomplete: "current-password", required: true, "aria-label": "Factory token" }),
    h("div", { style: "margin-top:12px" }, h("button", { class: "primary", type: "submit" }, "Unlock"))));
}
