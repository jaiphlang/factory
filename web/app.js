// Jaiph Factory UI. No build step, no framework: this file is the router and
// the refresh loop; each page is a module under views/, and what they share
// is under lib/.

import { clearRefreshError } from "./lib/dom.js";
import { arriveAtIssues, forgetSignature, hooks, route, ui } from "./lib/state.js";
import { CHORD_TIMEOUT_MS, matchKey, pendingScope } from "./lib/shortcuts.js";
import { loginFromLink, renderChrome, showLogin, showRefreshError } from "./views/chrome.js";
import { renderAccount, signIn } from "./views/account.js";
import { buildCommands } from "./views/commands.js";
import { VIEWS } from "./views/index.js";

let refreshing = false;
let currentRoute = "";

async function refresh(force = false) {
  if (refreshing && !force) return;
  refreshing = true;
  const { name, arg } = route();
  const here = `${name}/${arg}`;
  if (here !== currentRoute) {
    const previous = currentRoute;
    currentRoute = here;
    forgetSignature();
    ui.step = null;
    if (name === "run") ui.runTab = "steps";
    if (name === "issues") arriveAtIssues(previous);
    window.scrollTo(0, 0);
  }
  if (force) forgetSignature();
  try {
    await (VIEWS[name] ?? VIEWS.floor)(arg);
    renderChrome();
    clearRefreshError();
    renderAccount(ui.status);
  } catch (error) {
    showRefreshError(error);
  } finally {
    refreshing = false;
  }
}

hooks.refresh = refresh;
hooks.login = (note) => signIn(note, showLogin);

// One listener for every shortcut; the registry lives in views/commands.js.
const commands = buildCommands();
hooks.commands = commands;
let keyState = { pending: null };
let chordTimer = 0;
// Marks the body while a chord is pending so the CSS can highlight its area.
function showChord() {
  clearTimeout(chordTimer);
  const scope = pendingScope(keyState);
  if (scope) {
    document.body.dataset.chord = scope;
    chordTimer = setTimeout(showChord, CHORD_TIMEOUT_MS + 1);
  } else {
    delete document.body.dataset.chord;
  }
}
window.addEventListener("keydown", (event) => {
  const result = matchKey(commands, event, keyState);
  keyState = result.state;
  showChord();
  if (result.handled) event.preventDefault();
  result.command?.run();
});

window.addEventListener("hashchange", () => refresh(true));
setInterval(() => {
  if (document.visibilityState === "visible") refresh();
}, 2500);
loginFromLink().finally(() => refresh(true));
