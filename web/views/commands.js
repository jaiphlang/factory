// The registry of keyboard commands: go-to chords for each page, `f` chords
// for each pipeline station, and one command per issue action. An issue action is on only while the issue view
// shows the button for it, so it is valid for the issue's state, and it
// clicks that button: the keyboard and the mouse run the same handler.

import { closeDialog, openCheatSheet, openPalette, paletteOpen } from "./palette.js";
import { ariaKeys, GO_KEYS, LINKS, neighbourIssue, STATION_KEYS } from "../lib/shortcuts.js";
import { hooks, route, ui, view } from "../lib/state.js";
import { currentTheme } from "../lib/background.js";
import { toggleTheme } from "./chrome.js";
import { STATIONS } from "./parts.js";

// [button, label, second key of "a <key>"]
const ACTIONS = [
  ["approve", "Approve", "a"],
  ["reject", "Reject", "r"],
  ["send-back", "Send back", "b"],
  ["answer", "Send answer", "s"],
  ["undo", "Undo", "u"],
  ["reopen", "Reopen", "o"],
  ["cancel", "Cancel run", "x"],
];

// A hidden or disabled button is off: the keyboard must not click what the mouse cannot.
const button = (name) => {
  const node = view.querySelector(`[data-cmd="${name}"]`);
  return node && !node.hidden && !node.disabled ? node : null;
};

// The first visible, enabled green primary button: what Ctrl/Cmd+Enter clicks.
const primary = () => [...view.querySelectorAll("[data-primary]")].find((node) => !node.hidden && !node.disabled) ?? null;

// The first visible, enabled button tagged `data-cancel` that would discard nothing: in a form, typed text blocks it (Esc never loses a draft).
// A form may bring its own `dirty()` when its fields start filled (the schedule editor).
export const typed = (node) => {
  const form = node.closest?.("form");
  if (typeof form?.dirty === "function") return form.dirty();
  return Boolean(form) && [...form.querySelectorAll("textarea"), ...form.querySelectorAll("input")]
    .some((field) => field.type !== "checkbox" && String(field.value ?? "").trim() !== "");
};
const cancel = () => [...view.querySelectorAll("[data-cancel]")].find((node) => !node.hidden && !node.disabled && !typed(node)) ?? null;

const getAttr = (node, name) => (typeof node.getAttribute === "function" ? node.getAttribute(name) : node.attrs?.[name]) ?? "";
const hintOf = (node) => [...node.querySelectorAll("kbd")].find((kbd) => String(kbd.className).split(/\s+/).includes("key-hint")) ?? null;

function setOff(node, on) {
  const parts = String(node.className).split(/\s+/).filter(Boolean);
  const has = parts.includes("off");
  if (on === has) return;
  node.className = on ? [...parts, "off"].join(" ") : parts.filter((part) => part !== "off").join(" ");
}

function markCancel(node) {
  const hint = hintOf(node);
  if (!hint) return;
  const off = typed(node);
  setOff(hint, off);
  const base = getAttr(node, "title").replace(/ \(Esc(?: off)?\)$/, "") || "Cancel";
  node.setAttribute("title", off ? `${base} (Esc off)` : `${base} (Esc)`);
  if (off) {
    node.setAttribute("aria-label", `${base} (Esc off)`);
    node.removeAttribute("aria-keyshortcuts");
  } else {
    node.removeAttribute("aria-label");
    const keys = ariaKeys(hooks.commands, "cancel");
    if (keys) node.setAttribute("aria-keyshortcuts", keys);
  }
}

// Strike through the Esc chip when typed text would block the key, so the hint and the key cannot disagree.
export function syncCancelHints() {
  if (!view) return;
  for (const node of view.querySelectorAll("[data-cancel]")) markCancel(node);
}

let watching = false;
function watchCancelHints() {
  if (watching) return;
  watching = true;
  view?.addEventListener("input", syncCancelHints);
  hooks.afterPaint = syncCancelHints;
}

// Opens the New issue form on the Issues screen and focuses its message; it never closes the form.
function openNewIssue() {
  if (!ui.newIssue) {
    ui.createAnother = true;
  }
  ui.newIssue = true;
  ui.focusNewIssue = true;
  if (/^#\/issues(\/|$)/.test(location.hash)) hooks.refresh(true);
  else location.hash = "#/issues";
}

const openIssueId = () => (route().name === "issue" ? route().arg : "");
const goIssue = (step) => () => { location.hash = `#/issue/${neighbourIssue(ui.issueIds, openIssueId(), step)}`; };
const hasIssue = (step) => () => neighbourIssue(ui.issueIds, openIssueId(), step) !== null;

export function buildCommands() {
  watchCancelHints();
  const commands = [];
  commands.push(
    { id: "palette", label: "Open command palette", keys: "mod+k", run: () => openPalette(commands) },
    { id: "search", label: "Search", keys: "/", run: () => openPalette(commands) },
    { id: "help", label: "Show shortcuts", keys: "?", run: () => openCheatSheet(commands) },
    { id: "close", label: "Close", keys: "Escape", when: paletteOpen, run: closeDialog },
    { id: "cancel", label: "Cancel", keys: "Escape", when: () => !paletteOpen() && Boolean(cancel()), run: () => cancel()?.click() });
  commands.push({ id: "new-issue", label: "New issue", keys: "n", run: openNewIssue });
  commands.push({ id: "primary", label: "Submit", keys: "mod+enter", when: () => Boolean(primary()), run: () => primary()?.click() });
  commands.push(
    { id: "prev-issue", label: "Previous issue", keys: "mod+arrowleft", when: hasIssue(-1), run: goIssue(-1) },
    { id: "next-issue", label: "Next issue", keys: "mod+arrowright", when: hasIssue(1), run: goIssue(1) });
  for (const [name, label] of LINKS) {
    if (GO_KEYS[name]) commands.push({ id: `go-${name}`, label: `Go to ${label}`, keys: ["g", GO_KEYS[name]], run: () => { location.hash = `#/${name === "floor" ? "" : name}`; } });
  }
  for (const station of STATIONS.filter((entry) => entry.href)) {
    commands.push({ id: `flow-${station.key}`, label: `Open ${station.label}`, keys: ["f", STATION_KEYS[station.key]], run: () => { location.hash = station.href; } });
  }
  // The label is read each time the palette opens, so it names the theme the switch would go to now.
  commands.push({ id: "theme", get label() { return currentTheme() === "dark" ? "Switch to light mode" : "Switch to dark mode"; }, aliases: "theme dark light colour",
    run: () => toggleTheme(currentTheme() === "dark" ? "light" : "dark") });
  for (const [name, label, key] of ACTIONS) {
    commands.push({ id: `issue-${name}`, label, keys: ["a", key], when: () => Boolean(button(name)), run: () => button(name)?.click() });
  }
  return commands;
}
