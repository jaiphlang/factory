// Schedules: what the factory starts by itself, and suggested ones to add.

import { api, attempt } from "../lib/api.js";
import { describe } from "../lib/cron.js";
import { emptyState, h } from "../lib/dom.js";
import { ago, chip, clock, runChip, until } from "../lib/format.js";
import { hooks, paint, ui } from "../lib/state.js";
import { banners } from "./chrome.js";
import { saved, scheduleForm } from "./schedule-form.js";

const toggle = (name, on, change) =>
  h("input", { type: "checkbox", checked: on, "aria-label": `${name} enabled`, onchange: (event) => change(event.target.checked) });

const action = (schedule) => `${schedule.def}(${Object.values(schedule.args ?? {}).map((value) => JSON.stringify(value)).join(", ")})${schedule.worker === "host" ? " on the host worker" : ""}`;

export async function schedulesView() {
  const [status, { schedules, ...choices }] = await Promise.all([api("/status"), api("/schedules")]);
  ui.status = status;
  const form = ui.scheduleForm;
  const editing = form?.id ? schedules.find((schedule) => schedule.id === form.id) : null;
  const open = (id, preset) => { ui.scheduleForm = { id, preset }; hooks.redraw(); };
  const suggestions = choices.suggestions ?? [];
  paint([schedules, choices, status.paused, form?.id, form?.preset?.id], () => [
    banners(),
    h("div", { class: "head" }, h("div", {},
      h("p", {}, "Flows of your workflows on a cron clock, in each schedule's time zone (the server's, unless one is set). Findings they return, and issues they file, go to triage.")),
      form ? null : h("button", { onclick: () => open("") }, "New schedule")),
    form && (!form.id || editing) ? scheduleForm(editing, choices) : null,
    h("section", { class: "panel" },
      schedules.length ? h("table", {},
        h("thead", {}, h("tr", {}, ["Schedule", "Cron", "On", "Next", "Last run", ""].map((label) => h("th", {}, label)))),
        h("tbody", {}, schedules.map((schedule) => {
          const last = schedule.last;
          return h("tr", {},
            h("td", {}, h("strong", {}, schedule.title), h("div", { class: "mono muted" }, action(schedule))),
            h("td", {}, h("div", { class: "mono" }, schedule.cron), h("div", { class: "muted" }, describe(schedule.cron), schedule.timezone ? ` (${schedule.timezone})` : "")),
            h("td", {}, toggle(schedule.title, schedule.enabled, (on) => attempt(() => saved(`/schedules/${schedule.id}`, { enabled: on }), on ? "Enabled" : "Disabled"))),
            h("td", {}, schedule.running ? chip("running", "run", true) : schedule.enabled ? (schedule.next_run_at ? h("span", { title: clock(schedule.next_run_at) }, until(schedule.next_run_at)) : "paused") : h("span", { class: "muted" }, "off")),
            h("td", {}, last
              ? h("div", {}, h("div", { class: "row" }, runChip(last.status), last.findings === undefined ? null : h("span", {}, `${last.findings} finding(s), ${last.filed} new`), h("span", { class: "muted" }, ago(last.at))),
                  h("div", { class: "muted clip" }, last.summary.slice(0, 220)))
              : h("span", { class: "muted" }, "never")),
            h("td", {}, h("div", { class: "row" },
              h("details", { class: "menu actions", ontoggle: closeOnOutside, onclick: (event) => { if (event.target.closest && event.target.closest("button")) event.currentTarget.removeAttribute("open"); } },
                h("summary", { "aria-label": `More for ${schedule.title}`, title: "More" }, "☰"),
                h("div", { class: "menu-list" },
                schedule.running ? null : h("button", { class: "small", onclick: () => attempt(() => api(`/schedules/${schedule.id}/run`, {}), schedule.def === "ship" ? "Ship queued" : "Started") }, "Run now"),
                h("button", { class: "small", "data-edit": schedule.id, onclick: () => open(schedule.id) }, "Edit"),
                h("button", { class: "small danger", "data-delete": schedule.id, onclick: () => {
                  if (confirm(`Delete the ${schedule.title} schedule?`)) attempt(() => saved(`/schedules/${schedule.id}/delete`, {}), "Schedule deleted");
                } }, "Delete"))))),
          );
        })))
        : emptyState("No schedules.", h("button", { onclick: () => open("") }, "New schedule"))),
    // A suggestion only fills the form, with Enabled off; nothing is added without Save.
    form || !suggestions.length ? null : h("section", { class: "panel" }, h("h2", {}, "Suggested"),
      h("table", {}, h("tbody", {}, suggestions.map((suggestion) => h("tr", {},
        h("td", {}, h("strong", {}, suggestion.title), h("div", { class: "mono muted" }, action(suggestion))),
        h("td", {}, h("button", { class: "small", "data-suggest": suggestion.id, onclick: () => open("", suggestion) }, "Add"))))))),
  ]);
}

// An open row menu closes on a click elsewhere or on Escape.
function closeOnOutside(event) {
  const menu = event.target;
  if (!menu.open) return;
  const close = (e) => {
    if (e.type === "keydown" && e.key !== "Escape") return;
    if (e.type === "click" && menu.contains(e.target)) return;
    menu.removeAttribute("open");
  };
  const stop = () => {
    document.removeEventListener("click", close);
    document.removeEventListener("keydown", close);
    menu.removeEventListener("toggle", onClose);
  };
  const onClose = () => { if (!menu.open) stop(); };
  menu.addEventListener("toggle", onClose);
  document.addEventListener("click", close);
  document.addEventListener("keydown", close);
}
