// The registry of keyboard commands: go-to chords for each page, `f` chords
// for each pipeline station, and one command per issue action. An issue action is on only while the issue view
// shows the button for it, so it is valid for the issue's state, and it
// clicks that button: the keyboard and the mouse run the same handler.

import { closeDialog, openCheatSheet, openPalette, paletteOpen } from "./palette.js";
import { GO_KEYS, LINKS, STATION_KEYS } from "../lib/shortcuts.js";
import { hooks, ui, view } from "../lib/state.js";
import { STATIONS } from "./parts.js";

// [button, label, second key of "a <key>"]
const ACTIONS = [
  ["approve", "Approve", "a"],
  ["reject", "Reject", "r"],
  ["send-back", "Send back", "b"],
  ["retry", "Retry", "t"],
  ["accept", "Accept", "c"],
  ["dismiss", "Dismiss", "d"],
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

// Opens the New issue form on the Issues screen and focuses its message; it never closes the form.
function openNewIssue() {
  ui.newIssue = true;
  ui.focusNewIssue = true;
  if (/^#\/issues(\/|$)/.test(location.hash)) hooks.refresh(true);
  else location.hash = "#/issues";
}

export function buildCommands() {
  const commands = [];
  commands.push(
    { id: "palette", label: "Open command palette", keys: "mod+k", run: () => openPalette(commands) },
    { id: "search", label: "Search", keys: "/", run: () => openPalette(commands) },
    { id: "help", label: "Show shortcuts", keys: "?", run: () => openCheatSheet(commands) },
    { id: "close", label: "Close", keys: "Escape", when: paletteOpen, run: closeDialog });
  commands.push({ id: "new-issue", label: "New issue", keys: "n", run: openNewIssue });
  commands.push({ id: "primary", label: "Submit", keys: "mod+enter", when: () => Boolean(primary()), run: () => primary()?.click() });
  for (const [name, label] of LINKS) {
    if (GO_KEYS[name]) commands.push({ id: `go-${name}`, label: `Go to ${label}`, keys: ["g", GO_KEYS[name]], run: () => { location.hash = `#/${name === "floor" ? "" : name}`; } });
  }
  for (const station of STATIONS) {
    commands.push({ id: `flow-${station.key}`, label: `Open ${station.label}`, keys: ["f", STATION_KEYS[station.key]], run: () => { location.hash = `#/issues/${station.key}`; } });
  }
  for (const [name, label, key] of ACTIONS) {
    commands.push({ id: `issue-${name}`, label, keys: ["a", key], when: () => Boolean(button(name)), run: () => button(name)?.click() });
  }
  return commands;
}
