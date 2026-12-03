// The frame around every page: the top bar, the banners that say why the
// factory is not moving or is not guarded, and the login form.

import { api, attempt, NotCached, Unauthorized } from "../lib/api.js";
import { applyBackground, savedBackground } from "../lib/background.js";
import { fieldError, h, notice, pageError, pageErrorNotice } from "../lib/dom.js";
import { NO_FALLBACK, chip, noFallback, until } from "../lib/format.js";
import { forgetSignature, goTo, hooks, painted, route, ui, view } from "../lib/state.js";
import { GO_KEYS, LINKS, underlineKey } from "../lib/shortcuts.js";
import { commandButton, keyAttrs, legendRow } from "./parts.js";
import { healthBanner, releaseBanner } from "./health.js";

// Pages that belong under another entry in the navigation.
const PARENT = { run: "runs", issue: "issues", skills: "resources", ship: "floor" };
const PAGE_NAME = Object.fromEntries([...LINKS, ["issue", "Issue"], ["run", "Run"], ["ship", "Floor"], ["skills", "Skills"]]);

export function pauseControl(paused) {
  return h("button", { class: `small ${paused ? "btn-go" : ""}`, onclick: () => attempt(() => api("/pause", { paused: !paused }), paused ? "Factory resumed" : "Factory paused") },
    paused ? "Resume" : "Pause");
}

export function toggleTheme(theme) {
  if (theme === "dark") document.documentElement.setAttribute("data-theme", "dark");
  else document.documentElement.removeAttribute("data-theme");
  try { localStorage.setItem("jaiph-theme", theme); } catch { /* Storage can be blocked; the change lasts until reload. */ }
  applyBackground(savedBackground(theme));
  hooks.redraw();
}

function navLabel(label, key) {
  const [before, letter, after] = underlineKey(label, key);
  return letter ? [before, h("u", { class: "nav-key" }, letter), after] : [label];
}

export function renderChrome() {
  const status = ui.status;
  if (!status) return;
  document.getElementById("project").textContent = status.project;
  const footer = document.getElementById("footer");
  if (footer) footer.textContent = status.version ? `Jaiph Factory ${status.version}` : "Jaiph Factory";
  const page = PAGE_NAME[route().name] ?? "Floor";
  document.title = `${status.needs_you.length ? `(${status.needs_you.length}) ` : ""}${page} · ${status.project} · Jaiph Factory`;
  const current = PARENT[route().name] ?? route().name;
  const badge = (name) => {
    // Waiting for you: the Needs your review tag (Review, a ringed ?) with the count.
    if (name === "issues" && status.needs_you.length) return h("span", { class: "chip phase phase-review ask", title: "waiting for you" }, String(status.needs_you.length));
    // Running: the Build tag with the live dot and the count.
    if (name === "floor" && status.in_flight.length) return chip(String(status.in_flight.length), "phase phase-build", true);
    return null;
  };
  // A click on the page already shown arrives there again (goTo), where the
  // browser would do nothing; a click with a modifier keeps its usual meaning.
  const navLink = ([name, label]) =>
    h("a", { href: `#/${name === "floor" ? "" : name}`, "aria-current": current === name ? "page" : null, ...keyAttrs(`go-${name}`, label),
      onclick: (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button) return;
        event.preventDefault();
        goTo(`#/${name === "floor" ? "" : name}`);
      } },
      h("span", {}, ...navLabel(label, GO_KEYS[name])), badge(name));
  document.getElementById("nav").replaceChildren(...LINKS.map(navLink));

  document.getElementById("top-side").replaceChildren(...[
    status.demo ? chip("demo agent", "agent") : null,
    commandButton({ class: "small", onclick: () => hooks.commands.find((command) => command.id === "palette")?.run() }, "Search", "palette"),
  ].filter(Boolean));
}

// Where notices go: every notice of every severity is shown, in the order it
// was posted, oldest first; notices posted at the same time keep their order.
// A page puts the result at the top, or directly below its flow widget when it
// has one.
const postedOf = (node) => node.postedAt ?? Infinity;
export function placeNotices(items) {
  return items.filter(Boolean).map((node, at) => [node, at]).sort(([a, i], [b, j]) => postedOf(a) - postedOf(b) || i - j).map(([node]) => node);
}

// Everything that stops the factory from starting work, said once, on top.
export function banners(...extra) {
  const status = ui.status;
  // An action or refresh error goes with the other notices, not above the page.
  const out = [pageErrorNotice()];
  if (status.paused) out.push(notice("warning", "The factory is paused. Runs in flight finish; nothing new starts until you resume. ", pauseControl(true)));
  for (const item of status.setup) out.push(notice("warning", item.text, " ", h("a", { href: "#/settings" }, "Open settings")));
  if (status.usage.state === "holding") {
    const resets = status.usage.last.readings?.claude?.session_resets;
    out.push(notice("warning", `Waiting for agent capacity: ${status.usage.last.why || "no agent can take work"}. Runs in flight finish; no new agent work starts.`,
      status.usage.next_check_at ? ` Next check ${until(status.usage.next_check_at)}.` : "",
      resets ? ` Claude's session resets ${resets}.` : "",
      noFallback(status.usage.last) ? ` ${NO_FALLBACK}` : "", " ",
      h("button", { class: "link", disabled: status.usage.probing, onclick: () => attempt(() => api("/usage-probe", {}), "Checking agent capacity") },
        status.usage.probing ? "Checking…" : "Check now")));
  }
  if (status.budget.exhausted) out.push(notice("warning", `Today's budget of ${status.budget.limit} agent runs is used up. Work resumes as older runs age out of the 24-hour window.`));
  if (status.clone.sync_error) {
    out.push(notice({ severity: "error", at: status.clone.sync?.since ?? status.clone.sync?.at, kind: "condition" }, `The factory's copy of your repository could not take the new commits from your ${status.base_branch}: ${status.clone.sync_error} Checking and landing wait until this is fixed.`,
      h("button", { class: "link", onclick: () => attempt(() => api("/clone/sync", {}), "Trying the sync again") }, "Try again")));
  }
  for (const problem of status.worker?.problems ?? []) out.push(workerBanner(problem, status.worker, status.last_error));
  const done = healthBanner(status);
  if (done) out.push(done);
  for (const text of status.missing_defs ?? []) out.push(notice("error", text));
  if (status.wait_cycle) out.push(notice("warning", status.wait_cycle));
  const shownAsWorker = (status.worker?.problems ?? []).some((problem) => problem.kind === "down" && !problem.error);
  if (status.last_error && !shownAsWorker) {
    out.push(notice({ severity: "error", at: status.last_error_at, kind: "condition" }, status.last_error,
      status.last_error_details ? h("details", {}, h("summary", {}, "Details"), h("pre", {}, status.last_error_details)) : null));
  }
  const unguarded = tokenBanner(status.accounts?.enabled ? "" : status.auth_mode);
  if (unguarded) out.push(unguarded);
  const release = releaseBanner(status, (path, done) => attempt(() => api(path, {}), done));
  if (release) out.push(release);
  return placeNotices([...out, ...extra]);
}

// No token guards the UI and API: by FACTORY_TOKEN=off, or an install from
// before init stored one, which gets Set a token.
function tokenBanner(mode) {
  if (mode === "off") return notice("warning", "No token guards this factory (FACTORY_TOKEN=off): any program on this machine can use it.");
  if (mode !== "none") return null;
  return notice("warning", "No token guards this factory: any program on this machine can use it. ",
    h("button", { class: "link", onclick: setToken }, "Set a token"));
}

async function setToken() {
  try {
    const { file } = await api("/token", {});
    showLogin(`Token set. Sign in again with the link in the factory's log, or the token in ${file}.`);
  } catch (error) {
    if (error instanceof Unauthorized) showLogin();
    else pageError(error.message);
  }
}

// What waits while a worker is down, by its role.
const WAITS = { all: "No work runs", agent: "Agent work waits", host: "Syncing and landing wait" };

// A worker on another machine tries again with a growing delay.
const retrying = (problem) => (problem.retry_at
  ? `the factory tries again ${until(problem.retry_at)}.`
  : "the factory tries again every minute.");

// What fixes a remote worker that is down: its host key in Settings, else
// trying again now.
function remoteAction(problem) {
  if (!problem.reason) return null;
  if (problem.reason === "untrusted" || problem.reason === "changed") return [" ", h("a", { href: "#/settings" }, "Open settings")];
  return [" ", h("button", { class: "link", onclick: () => attempt(() => api("/worker/retry", {}), "Trying the agent worker again") }, "Retry now")];
}

// A worker on older or shipped workflows, or down: one sentence, the raw text behind Details.
function workerBanner(problem, worker, lastError) {
  const short = (sha) => String(sha ?? "").slice(0, 7);
  const down = problem.kind === "down";
  const text = down ? `${problem.error || lastError || "Unknown error: the agent worker (container) is down."} ${WAITS[problem.role] ?? WAITS.all} until it starts; ${retrying(problem)}`
    : problem.kind === "fallback" ? `The ${problem.label} could not load the workflows at ${short(problem.failed)}, so it runs the last ones that loaded (${short(problem.commit)}).`
    : problem.kind === "shipped" ? `The ${problem.label} could not load the workflows at ${short(problem.failed)} and none loaded before, so it runs the shipped ones, for syncing and landing only.`
    : `The ${problem.label} could not load the changed workflows, so it keeps the ones it had.`;
  return notice({ severity: down || problem.kind === "shipped" ? "error" : "info", at: problem.since, kind: "condition" }, text,
    !down && worker.issue ? [" ", h("a", { href: `#/issue/${worker.issue}` }, worker.issue), " fixes them."] : null,
    down ? remoteAction(problem) : null,
    h("details", { class: "notice-details" }, h("summary", {}, "Details"), h("pre", {}, down ? worker.log.slice(-15).join("\n") : problem.error)));
}

// The login form. It is drawn once: the refresh loop calling again keeps
// what is typed; a `note` replaces the text above the field.
export function showLogin(note) {
  const shown = view.querySelector("form.login");
  if (shown) {
    if (note) shown.querySelector("p").textContent = note;
    return;
  }
  const text = note ?? (painted()
    ? "The session ended. Sign in again with the login link or the factory token."
    : "Open the login link the factory printed at its first start, or paste FACTORY_TOKEN or the token file in its state directory.");
  forgetSignature();
  view.replaceChildren(h("form", { class: "panel login", onsubmit: async (event) => {
    event.preventDefault();
    const field = event.target.token;
    try {
      await api("/login", { token: field.value });
      hooks.refresh(true);
    } catch (error) {
      fieldError(field, error instanceof Unauthorized ? "That is not this factory's token" : error.message);
    }
  } },
    h("h2", {}, "Factory token"),
    h("p", { class: "muted" }, text),
    h("input", { type: "password", name: "token", autocomplete: "current-password", required: true, "aria-label": "Factory token" }),
    h("div", { style: "margin-top:12px" }, h("button", { class: "primary", type: "submit" }, "Unlock"))));
}

// A login link (#token=…) signs in from the fragment, which the browser
// never sends to a server. The token leaves the address bar before anything
// else runs, so it is not kept in history or shown.
export async function loginFromLink() {
  const token = /^#token=([^&]*)/.exec(location.hash)?.[1];
  if (token === undefined) return;
  history.replaceState(null, "", `${location.pathname}${location.search}`);
  try {
    await api("/login", { token: decodeURIComponent(token) });
  } catch (error) {
    if (error instanceof Unauthorized) showLogin("The login link's token is not this factory's. Paste the current one.");
  }
}

// A failed refresh: 401 opens login (session-ended copy after the first
// paint); any other error is a banner on first paint, or a page error that
// leaves the last good page in place.
export function showRefreshError(error) {
  // A draw from the cache met an answer it does not hold yet; the network draw follows.
  if (error instanceof NotCached) return;
  if (error instanceof Unauthorized) {
    showLogin();
    return;
  }
  if (!painted()) {
    view.replaceChildren(notice("error", error.message));
    return;
  }
  const what = String(error.message || "The page could not refresh").replace(/\.+$/, "");
  pageError(`${what}. Try again, or reload.`, true);
}

// The legend's "?" toggle and the choice behind it.
const LEGEND_KEY = "jaiph-legend";

let legendHere = "";

// Shown unless the person hid it in this browser.
export function legendShown(storage = globalThis.localStorage) {
  let value = legendHere;
  try { value = storage.getItem(LEGEND_KEY) ?? legendHere; } catch { /* blocked: use the value kept in memory */ }
  return value !== "hidden";
}

// Storage can be blocked; the choice then lasts until reload.
export function setLegendShown(shown, storage = globalThis.localStorage) {
  legendHere = shown ? "shown" : "hidden";
  ui.legendHidden = !shown; // part of the views' redraw key
  try { storage.setItem(LEGEND_KEY, legendHere); } catch { /* blocked */ }
}

// The legend under the stages; its "?" toggle sits at the panel's top right.
export function legend(issues, redraw = () => hooks.redraw()) {
  const shown = legendShown();
  const label = shown ? "Hide legend" : "Show legend";
  return [
    shown ? legendRow(issues) : null,
    h("div", { class: "legend-toggle" },
      h("button", {
        class: "legend-q", type: "button", "aria-label": label, title: label,
        onclick: () => { setLegendShown(!shown); redraw(); },
      }, "?")),
  ];
}
