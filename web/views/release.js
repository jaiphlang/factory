// The banner for a newer release: what it is, its state, Update or Cancel
// update, and the changelog behind What's new.

import { h, notice } from "../lib/dom.js";

// `act(path, done)` posts to the API and redraws (chrome.js hands it in).
export function releaseBanner(status, act) {
  const update = status.update;
  if (!update) return null;
  const waiting = Boolean(update.waiting);
  const action = waiting
    ? h("button", { class: "link", onclick: () => act("/update/cancel", "Update cancelled") }, "Cancel update")
    : update.can_update
      ? h("button", { class: "link", onclick: () => act("/update", "Update queued") }, "Update")
      : null;
  const text = waiting
    ? "The update waits for running work to finish; nothing new starts until then."
    : update.auto_refused || ["A new version of the factory is available.", update.blocker, update.note].filter(Boolean).join(" ");
  const node = notice("info", text, " ", action,
    h("details", { class: "notice-details" }, h("summary", {}, "What's new"),
      h("p", {}, `Version ${update.version}, this factory runs ${update.current}.`),
      update.summary ? h("p", {}, update.summary) : null,
      update.manual_steps.length ? h("ul", {}, update.manual_steps.map((step) => h("li", {}, step))) : null,
      update.notes ? h("pre", {}, update.notes) : null,
      h("a", { href: update.url, target: "_blank", rel: "noopener noreferrer" }, "Release page")));
  node.className += " release";
  return node;
}
