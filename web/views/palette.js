// The command palette (Ctrl/Cmd+K, or /) and the shortcut cheat-sheet (?).
// Both are one modal dialog; closing it puts focus back where it was.

import { api, live } from "../lib/api.js";
import { h } from "../lib/dom.js";
import { commandText, filterItems, isMac as MAC, keyLabel } from "../lib/shortcuts.js";
import { ui } from "../lib/state.js";

const MAX_SHOWN = 8;
// Rows kept for issues that match only in their text, as the server keeps them.
const TEXT_ROWS = 3;
// Rows commands always leave to issues when there are any.
const MIN_ISSUE_ROWS = 3;
// How long typing pauses before the issues are searched.
const SEARCH_DELAY_MS = 150;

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

// Search commands and issues; Enter runs the highlighted one. Commands lead,
// marked "> ", then issues. Commands are
// filtered here. Issues come from the server's search as the user types
// (GET /api/search): id and title matches rank with the commands, issues
// that match only in their text follow, with a snippet. An empty query
// lists the issues that need a human.
export function openPalette(commands) {
  const needsYou = (ui.status?.needs_you ?? []).map((issue) => ({ id: issue.id, title: issue.title, snippet: "" }));
  let issues = needsYou;
  let answered = ""; // the query `issues` answers
  let failed = "";
  let searching = null; // settles when the search for the current query has answered
  let timer = null;
  let query = "";
  let index = 0;
  const list = h("ul", { class: "plain-list", role: "listbox", id: "palette-list" });
  const input = h("input", { type: "text", role: "combobox", "aria-controls": "palette-list", "aria-expanded": "true", "aria-label": "Search commands and issues", placeholder: "Search commands and issues" });

  const commandRows = () => commands.filter((command) => command.id !== "palette" && command.id !== "close" && (!command.when || command.when()))
    .map((command) => ({ text: commandText(command), label: `> ${command.label}`, hint: keyLabel(command, MAC), run: () => command.run() }));
  const issueRows = () => issues.map((issue) => ({ text: `${issue.id} ${issue.title}`, label: `${issue.id} ${issue.title}`, snippet: issue.snippet, hint: "issue",
    run: () => { location.hash = `#/issue/${encodeURIComponent(issue.id)}`; } }));
  const shown = () => {
    const found = issueRows();
    const commandHits = filterItems(commandRows(), query);
    const titleHits = filterItems(found, query);
    // Matches outside the title do not fuzzy-match; they follow, once they answer this query.
    const rest = query.trim() && answered === query ? found.filter((row) => !titleHits.includes(row)) : [];
    // Commands lead but leave room for a few issues; issues keep the server's order.
    const issueCount = titleHits.length + rest.length;
    const commandsShown = commandHits.slice(0, MAX_SHOWN - Math.min(issueCount, MIN_ISSUE_ROWS));
    const room = MAX_SHOWN - commandsShown.length;
    const titlesShown = titleHits.slice(0, room - Math.min(rest.length, TEXT_ROWS));
    return [...commandsShown, ...titlesShown, ...rest].slice(0, MAX_SHOWN);
  };
  const draw = () => {
    const rows = shown();
    const waiting = Boolean(query.trim()) && answered !== query && !failed;
    index = Math.min(index, Math.max(rows.length - 1, 0));
    list.replaceChildren(...rows.map((row, at) => h("li", { role: "option", "aria-selected": at === index ? "true" : "false", class: at === index ? "selected" : "",
      onmousedown: (event) => { event.preventDefault(); choose(row); } },
    h("span", { class: "palette-row" }, row.label, row.snippet ? h("small", {}, row.snippet) : null), row.hint ? h("kbd", {}, row.hint) : null)));
    if (failed) list.append(h("li", { class: "muted" }, failed));
    else if (!rows.length) list.append(h("li", { class: "muted" }, waiting ? "Searching…" : "No match"));
    input.setAttribute("aria-activedescendant", "");
  };
  const choose = (row) => {
    closeDialog();
    row?.run();
  };
  const search = (text) => {
    clearTimeout(timer);
    failed = "";
    if (!text.trim()) {
      issues = needsYou;
      answered = "";
      searching = null;
      return;
    }
    searching = new Promise((settle) => {
      timer = setTimeout(async () => {
        try {
          const { results } = await live(`/search?q=${encodeURIComponent(text)}`);
          if (query === text) {
            issues = results;
            answered = text;
          }
        } catch (error) {
          if (query === text) failed = error.message ? `Issue search failed: ${error.message}` : "Issue search failed";
        }
        settle();
        if (dialog && query === text) draw();
      }, SEARCH_DELAY_MS);
    });
  };

  input.addEventListener("input", () => { query = input.value; index = 0; search(query); draw(); });
  input.addEventListener("keydown", (event) => {
    const count = shown().length;
    if (event.key === "ArrowDown") index = count ? (index + 1) % count : 0;
    else if (event.key === "ArrowUp") index = count ? (index - 1 + count) % count : 0;
    else if (event.key === "Enter") {
      event.preventDefault();
      // Enter before the issues have answered waits for them.
      const asked = query;
      const open = dialog;
      return Promise.resolve(searching).then(() => dialog === open && query === asked && choose(shown()[index]));
    } else if (event.key === "Escape") return closeDialog();
    else if (event.key === "Tab") event.preventDefault();
    else return;
    event.preventDefault();
    draw();
  });

  const box = show("Command palette", input, list);
  box.classList.add("palette");
  draw();
  input.focus();
}

// Shortcuts that are available now, as the palette already filters.
export function openCheatSheet(commands) {
  const live = commands.filter((command) => command.keys && (!command.when || command.when()));
  const box = show("Keyboard shortcuts", h("h2", {}, "Shortcuts"),
    h("ul", { class: "plain-list keys" }, live.map((command) => h("li", {}, h("span", {}, command.label), h("kbd", {}, keyLabel(command, MAC))))));
  box.focus();
}
