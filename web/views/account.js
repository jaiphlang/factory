// Accounts in the UI: the sign-in screen, who is signed in with Sign out
// in the top bar, and the Sign-in panel on Settings (docs/configuration.md#accounts).

import { api, attempt } from "../lib/api.js";
import { h } from "../lib/dom.js";
import { chip } from "../lib/format.js";
import { forgetSignature, hooks, painted, view } from "../lib/state.js";

// What the factory sends back to the sign-in screen after a failed sign-in (?signin=code).
const REASONS = {
  denied: "GitHub sign-in was cancelled. Sign in again to continue.",
  state: "That sign-in expired or was started in another browser. Sign in again.",
  failed: "GitHub did not finish the sign-in. Try again in a moment.",
  access: "This GitHub account has no access to this factory. Ask an admin to add it.",
  setup: "Sign-in is not set up: the factory has no GitHub client secret. Ask an admin to add it.",
};

let tokenForm = false;
let read = false;
let reason = "";

// The reason in the address, once, and out of the address bar.
function takeReason() {
  if (read) return;
  read = true;
  const code = new URLSearchParams(location.search).get("signin");
  if (code === null) return;
  reason = REASONS[code] ?? "";
  history.replaceState(null, "", `${location.pathname}${location.hash}`);
}

// The sign-in screen. With accounts off, or after "Use the factory token",
// the token form (`tokenLogin`) is what shows.
export async function signIn(note, tokenLogin) {
  takeReason();
  if (tokenForm || view.querySelector("section.signin")) return tokenForm ? tokenLogin(note) : undefined;
  let session = { accounts: false };
  try {
    session = await api("/session");
  } catch {
    // Without an answer the token form is the way in.
  }
  if (!session.accounts) return tokenLogin(note);
  const text = note ?? (reason || (painted() ? "Your session ended. Sign in again." : "Sign in with GitHub to open this factory."));
  reason = "";
  forgetSignature();
  view.replaceChildren(h("section", { class: "panel login signin" },
    h("h2", {}, "Sign in"),
    h("p", { class: "muted", role: "status" }, text),
    h("a", { class: "button primary", href: "/api/auth/github/login" }, "Sign in with GitHub"),
    session.token ? h("p", {}, h("button", { type: "button", class: "small", onclick: () => { tokenForm = true; tokenLogin(); } }, "Use the factory token")) : null));
}

async function afterEnding(work) {
  try {
    await work();
  } catch {
    // The session may already be gone; the sign-in screen is next either way.
  }
  tokenForm = false;
  forgetSignature();
  hooks.login();
}

// Who is signed in, with Sign out, after the top bar is drawn.
export function renderAccount(status) {
  const side = document.getElementById("top-side");
  const accounts = status?.accounts;
  if (!side || !accounts?.enabled) return;
  const who = accounts.user?.login ? `${accounts.user.login} · ${accounts.user.role}` : "Factory token";
  side.append(
    h("span", { class: "muted", title: "Signed in" }, who),
    h("button", { class: "small", onclick: () => afterEnding(() => api("/logout", {})) }, "Sign out"));
}

// The Sign-in panel of Settings, or null when accounts are off.
export function accountPanel(status) {
  const accounts = status.accounts;
  if (!accounts?.enabled) return null;
  const callback = accounts.callback_url || `${location.origin}${accounts.callback_path}`;
  const end = () => {
    if (!confirm("End every session? Everyone, you included, signs in again.")) return;
    attempt(() => api("/sessions/end-all", {}), "All sessions ended");
  };
  return h("div", {},
    h("dl", { class: "facts" },
      h("dt", {}, "Callback URL"), h("dd", { class: "mono" }, callback),
      h("dt", {}, "Scopes"), h("dd", { class: "mono" }, accounts.scope),
      h("dt", {}, "Client secret"), h("dd", {}, accounts.secret_set ? chip("set", "ok") : chip("missing", "bad")),
      h("dt", {}, "Sessions"), h("dd", {}, String(accounts.sessions), " ",
        accounts.user?.role === "admin" || !accounts.user?.login ? h("button", { class: "small", onclick: end }, "End all") : null)),
    h("p", { class: "muted hint" }, "Register the callback URL in your GitHub OAuth app. The secret is FACTORY_GITHUB_CLIENT_SECRET or the file github-client-secret in the state directory."));
}
