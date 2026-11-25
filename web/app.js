// Jaiph Factory UI. No build step, no framework: this file is the router and
// the refresh loop; each page is a module under views/, and what they share
// is under lib/.

import { Unauthorized } from "./lib/api.js";
import { h } from "./lib/dom.js";
import { forgetSignature, hooks, painted, route, ui, view } from "./lib/state.js";
import { CHORD_TIMEOUT_MS, matchKey, pendingScope } from "./lib/shortcuts.js";
import { loginFromLink, renderChrome, showLogin } from "./views/chrome.js";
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
    currentRoute = here;
    forgetSignature();
    ui.step = null;
    if (name === "run") ui.runTab = "steps";
    window.scrollTo(0, 0);
  }
  if (force) forgetSignature();
  try {
    await (VIEWS[name] ?? VIEWS.floor)(arg);
    renderChrome();
  } catch (error) {
    if (error instanceof Unauthorized) showLogin();
    else if (!painted()) view.replaceChildren(h("div", { class: "banner bad" }, error.message));
  } finally {
    refreshing = false;
  }
}

hooks.refresh = refresh;
hooks.login = showLogin;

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
