// State shared by the views, and the one function that puts a view on screen.

import { noticeClock } from "./dom.js";
import { syncLive } from "./time.js";

export const view = document.getElementById("view");

export const ui = {
  status: null,
  listFilter: "you",
  newIssue: false,
  // The schedule form: null, or { id } ("" when adding) with the cron typed so far.
  scheduleForm: null,
  createAnother: true,
  focusNewIssue: false,
  runTab: "steps",
  step: null,
  zoom: 1,
  skills: { form: "", draft: null, saving: false },
  // The related-repository form: "", "new", or the name being edited.
  resources: { form: "" },
  flow: { path: "", loaded: false, content: "", draft: "", head: "", version: 0, diagnostics: null, save: null, tab: "edit", def: "build", depth: "2", error: "", prompting: false },
  openRuns: {},
};

// The ids in server order, as the list the prev/next shortcuts walk.
export const issueIdsOf = (issues) => (issues ?? []).map((entry) => entry.id);

// Set by app.js, so a view can ask for a redraw or the login form without
// importing the router.
export const hooks = {
  refresh: () => {},
  // Draws again from cached answers, for a change only this page knows about.
  redraw: () => hooks.refresh(true, "redraw"),
  login: () => {},
  commands: [],
  afterPaint: () => {},
};

export function route() {
  const [name = "", ...rest] = location.hash.replace(/^#\/?/, "").split("/");
  return { name: name || "floor", arg: rest.map(decodeURIComponent).join("/") };
}

// Closes the New issue form. A typed message is kept and comes back the next
// time the form opens, so closing never loses it.
export function closeNewIssue() {
  if (!ui.newIssue) return;
  const typed = view?.querySelector?.("#body")?.value ?? "";
  if (typed.trim()) ui.newIssueDraft = typed;
  ui.newIssue = false;
  ui.createAnother = true;
}

// Every arrival at Issues closes the New issue form: from another page, from
// a pipeline station, or another station. Entry points (n, the + lamp, New
// issue) set focusNewIssue first so that their navigation keeps it open. A
// poll on the same page does not call this, so typing is undisturbed.
export function arriveAtIssues() {
  if (ui.focusNewIssue) return;
  closeNewIssue();
}

// Goes to `hash`. Asking for the page already shown counts as arriving there
// again (Issues closes its New issue form) and redraws it from the cache.
export function goTo(hash) {
  if (location.hash === hash || (hash === "#/" && !location.hash.replace(/^#\/?/, ""))) {
    if (route().name === "issues") arriveAtIssues();
    hooks.redraw();
    return;
  }
  location.hash = hash;
}

let lastSignature = "";
// Set while a draw from the cache has missed an answer: the page would be
// half drawn, so it is left as it is until the draw from the network.
let held = false;

export function holdPaint(on) {
  held = on;
}

export function forgetSignature() {
  lastSignature = "";
}

export function painted() {
  return lastSignature !== "";
}

// Re-rendering replaces the DOM, so carry over whatever the human is typing.
function keepInputs(render) {
  const kept = new Map();
  let focused = null;
  for (const node of view.querySelectorAll("[data-keep]")) {
    kept.set(node.dataset.keep, node.value);
    if (node === document.activeElement) focused = { key: node.dataset.keep, start: node.selectionStart, end: node.selectionEnd };
  }
  const scroll = window.scrollY;
  render();
  for (const node of view.querySelectorAll("[data-keep]")) {
    if (kept.has(node.dataset.keep)) node.value = kept.get(node.dataset.keep);
    if (focused && focused.key === node.dataset.keep) {
      node.focus();
      try {
        node.setSelectionRange(focused.start, focused.end);
      } catch {
        // Not a text control.
      }
    }
  }
  window.scrollTo(0, scroll);
}

// Draws a view, but only when what it shows has changed: the page polls,
// and redrawing identical content would drop selections and scroll.
export function paint(signatureSource, build) {
  if (held) return;
  // An event notice that has expired changes the page, so it counts too.
  if (JSON.stringify([signatureSource, noticeClock.due()]) === lastSignature) return;
  lastSignature = JSON.stringify([signatureSource, 0]);
  noticeClock.reset();
  keepInputs(() => view.replaceChildren(...[build()].flat(Infinity).filter((node) => node !== null && node !== undefined && node !== false)));
  hooks.afterPaint();
  syncLive();
}
