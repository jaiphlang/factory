// The command palette (Ctrl/Cmd+K, or /) and the shortcut cheat-sheet (?).
// Both are one modal dialog; closing it puts focus back where it was.

import { api } from "../lib/api.js";
import { h } from "../lib/dom.js";
import { filterItems, keyLabel } from "../lib/shortcuts.js";
import { ui } from "../lib/state.js";

const MAC = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");
const MAX_SHOWN = 8;

let dialog = null;
let returnTo = null;

export const paletteOpen = () => dialog !== null;

export function closeDialog() {
  if (!dialog) return;
  dialog.remove();
  dialog = null;
  returnTo?.focus?.();
  returnTo = null;
}

function show(label, ...children) {
  closeDialog();
  returnTo = document.activeElement;
  dialog = h("div", { class: "overlay", onmousedown: (event) => event.target === dialog && closeDialog() },
    h("div", { class: "dialog", role: "dialog", "aria-modal": "true", "aria-label": label, tabindex: "-1" }, children));
  document.body.append(dialog);
  return dialog.firstChild;
}

// Search commands and issues; Enter runs the highlighted one.
export async function openPalette(commands) {
  let issues = (ui.status?.needs_you ?? []).map((issue) => ({ id: issue.id, title: issue.title }));
  let query = "";
  let index = 0;
  const list = h("ul", { class: "plain-list", role: "listbox", id: "palette-list" });
  const input = h("input", { type: "text", role: "combobox", "aria-controls": "palette-list", "aria-expanded": "true", "aria-label": "Search commands and issues", placeholder: "Search commands and issues" });

  const items = () => [
    ...commands.filter((command) => command.id !== "palette" && command.id !== "close" && (!command.when || command.when()))
      .map((command) => ({ text: command.label, label: command.label, hint: keyLabel(command, MAC), run: () => command.run() })),
    ...issues.map((issue) => ({ text: `${issue.id} ${issue.title}`, label: `${issue.id} ${issue.title}`, hint: "issue", run: () => { location.hash = `#/issue/${encodeURIComponent(issue.id)}`; } })),
  ];
  const shown = () => filterItems(items(), query).slice(0, MAX_SHOWN);
  const draw = () => {
    const rows = shown();
    index = Math.min(index, Math.max(rows.length - 1, 0));
    list.replaceChildren(...(rows.length
      ? rows.map((row, at) => h("li", { role: "option", "aria-selected": at === index ? "true" : "false", class: at === index ? "selected" : "",
          onmousedown: (event) => { event.preventDefault(); choose(row); } }, h("span", {}, row.label), h("kbd", {}, row.hint)))
      : [h("li", { class: "muted" }, "No match")]));
    input.setAttribute("aria-activedescendant", "");
  };
  const choose = (row) => {
    closeDialog();
    row?.run();
  };

  input.addEventListener("input", () => { query = input.value; index = 0; draw(); });
  input.addEventListener("keydown", (event) => {
    const count = shown().length;
    if (event.key === "ArrowDown") index = count ? (index + 1) % count : 0;
    else if (event.key === "ArrowUp") index = count ? (index - 1 + count) % count : 0;
    else if (event.key === "Enter") return choose(shown()[index]);
    else if (event.key === "Escape") return closeDialog();
    else if (event.key === "Tab") event.preventDefault();
    else return;
    event.preventDefault();
    draw();
  });

  const box = show("Command palette", input, list);
  box.classList.add("palette");
  draw();
  input.focus();
  try {
    const all = await api("/issues");
    if (dialog) {
      issues = all.map((issue) => ({ id: issue.id, title: issue.title }));
      draw();
    }
  } catch {
    // The needs-you issues already in the list are enough.
  }
}

// Every shortcut in the registry, for reference.
export function openCheatSheet(commands) {
  const box = show("Keyboard shortcuts", h("h2", {}, "Shortcuts"),
    h("ul", { class: "plain-list keys" }, commands.map((command) => h("li", {}, h("span", {}, command.label), h("kbd", {}, keyLabel(command, MAC))))));
  box.focus();
}
