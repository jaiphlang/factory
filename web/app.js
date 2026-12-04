// Jaiph Factory UI. No build step, no framework: this file is the router and
// the refresh loop; each page is a module under views/, and what they share
// is under lib/.

import { NotCached, fromCache } from "./lib/api.js";
import { clearRefreshError, pageNotes, placePageError } from "./lib/dom.js";
import { arriveAtIssues, forgetSignature, hooks, route, ui } from "./lib/state.js";
import { CHORD_TIMEOUT_MS, matchKey, pendingScope } from "./lib/shortcuts.js";
import { loginFromLink, renderChrome, showLogin, showRefreshError } from "./views/chrome.js";
import { renderAccount, signIn } from "./views/account.js";
import { buildCommands } from "./views/commands.js";
import { VIEWS } from "./views/index.js";

const POLL_MS = 2500;
let refreshing = false;
let currentRoute = "";

// Puts the route's view on screen. The poll and `force` ("fresh") ask the
// network. "navigate" draws from the cached answers at once and asks the
// network only when they are older than one poll; "redraw" (a change only
// this page knows about) never asks unless something is not cached yet;
// "repaint" (a page error was set or cleared) never asks at all.
async function refresh(force = false, mode = "fresh") {
  if (refreshing && !force) return;
  refreshing = true;
  const { name, arg } = route();
  const here = `${name}/${arg}`;
  if (here !== currentRoute) {
    currentRoute = here;
    forgetSignature();
    ui.step = null;
    if (name === "run") ui.runTab = "steps";
    if (name === "issues") arriveAtIssues();
    window.scrollTo(0, 0);
  }
  if (force) forgetSignature();
  // `answered`: the server answered this draw. One drawn only from cached
  // answers proves nothing, so it keeps a refresh error.
  const draw = async (answered = true) => {
    await (VIEWS[name] ?? VIEWS.floor)(arg);
    renderChrome();
    if (answered) clearRefreshError();
    placePageError();
    renderAccount(ui.status);
  };
  try {
    if (force && mode !== "fresh") {
      const age = await fromCache(() => draw(false)).catch((error) => {
        if (error instanceof NotCached) return null;
        throw error;
      });
      // "repaint" (a page notice changed) never asks the server.
      if (mode === "repaint" && age === null) placePageError();
      if (mode === "repaint" || (age !== null && (mode === "redraw" || age < POLL_MS))) return;
      // Something was missing or old: fetch only that, reuse what is recent.
      // The strict pass painted holders that never fetched; paint again.
      if (age === null) forgetSignature();
      await fromCache(draw, { maxAge: POLL_MS, strict: false });
      return;
    }
    await draw();
  } catch (error) {
    showRefreshError(error);
  } finally {
    refreshing = false;
  }
}

hooks.refresh = refresh;
pageNotes.repaint = () => refresh(true, "repaint");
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

window.addEventListener("hashchange", () => refresh(true, "navigate"));
setInterval(() => {
  if (document.visibilityState === "visible") refresh();
}, POLL_MS);
loginFromLink().finally(() => refresh(true));
