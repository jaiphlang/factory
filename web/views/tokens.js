// The API tokens panel of Settings (docs/api-tokens.md): create a token for a
// person or for automation, see the ones that exist, revoke one. The value is
// shown once, right after it is made, and never again.

import { api, attempt } from "../lib/api.js";
import { h } from "../lib/dom.js";
import { chip } from "../lib/format.js";

const day = (iso) => String(iso).slice(0, 10);

function state(token) {
  if (token.revoked_at) return chip("revoked", "bad");
  if (Date.parse(token.expires_at) <= Date.now()) return chip("expired", "bad");
  return chip(`until ${day(token.expires_at)}`, "ok");
}

// The panel, or null unless accounts are on and the signed-in person is an
// admin. It loads its own list and redraws itself after each change.
export function tokensPanel(status) {
  if (!status.accounts?.enabled) return null;
  const user = status.accounts.user;
  if (user?.login && user.role !== "admin") return null;
  const box = h("div", {});
  const name = h("input", { type: "text", placeholder: "Name", maxlength: "80", "aria-label": "Token name" });
  const kind = h("select", { "aria-label": "Token for" }, h("option", { value: "automation" }, "Automation"), h("option", { value: "user" }, "A user"));
  const login = h("input", { type: "text", placeholder: "GitHub login", maxlength: "39", "aria-label": "GitHub login" });
  const role = h("select", { "aria-label": "Role" }, ["viewer", "approver", "admin"].map((value) => h("option", { value }, value)));
  const days = h("input", { type: "number", min: "1", max: "365", value: "30", "aria-label": "Days until it expires" });
  const shown = h("div", {});

  async function draw() {
    let tokens = [];
    try {
      tokens = (await api("/tokens")).tokens;
    } catch (error) {
      box.replaceChildren(h("p", { class: "muted" }, error.message));
      return;
    }
    box.replaceChildren(tokens.length
      ? h("table", { class: "table" }, tokens.map((token) => h("tr", {},
        h("td", {}, token.name),
        h("td", { class: "mono" }, `${token.prefix}…`),
        h("td", {}, token.user || "automation", " · ", token.role),
        h("td", {}, state(token)),
        h("td", {}, token.revoked_at ? null : h("button", { class: "small", onclick: () => revoke(token) }, "Revoke")))))
      : h("p", { class: "muted" }, "No tokens yet."));
  }

  async function revoke(token) {
    if (!confirm(`Revoke "${token.name}"? Anything using it stops working.`)) return;
    if (await attempt(() => api(`/tokens/${token.id}/revoke`, {}), "Token revoked")) draw();
  }

  async function create() {
    try {
      const made = await api("/tokens", { name: name.value, kind: kind.value, user: login.value, role: role.value, days: Number(days.value) });
      name.value = "";
      shown.replaceChildren(h("p", {}, "Copy this token now; it is not shown again."), h("p", { class: "mono" }, made.token));
    } catch (error) {
      shown.replaceChildren(h("p", { class: "bad", role: "alert" }, error.message));
    }
    draw();
  }

  draw();
  return h("div", {},
    box,
    h("div", { class: "row" }, name, kind, login, role, days, h("button", { class: "small", onclick: create }, "Create")),
    shown);
}
