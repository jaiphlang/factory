// Schedules and connectors: what the factory starts by itself.

import { api, attempt } from "../lib/api.js";
import { describe } from "../lib/cron.js";
import { emptyState, h } from "../lib/dom.js";
import { ago, chip, clock, RUN_TONE, until } from "../lib/format.js";
import { hooks, paint, ui } from "../lib/state.js";
import { banners } from "./chrome.js";
import { saved, scheduleForm } from "./schedule-form.js";

const toggle = (name, on, change) =>
  h("input", { type: "checkbox", checked: on, "aria-label": `${name} enabled`, onchange: (event) => change(event.target.checked) });

export async function schedulesView() {
  const [status, { schedules, ...choices }, { connectors }] = await Promise.all([api("/status"), api("/schedules"), api("/connectors")]);
  ui.status = status;
  const form = ui.scheduleForm;
  const editing = form?.id ? schedules.find((schedule) => schedule.id === form.id) : null;
  const open = (id) => { ui.scheduleForm = { id }; hooks.refresh(true); };
  paint([schedules, choices, connectors, status.paused, form?.id], () => [
    h("div", { class: "head" }, h("div", {}, h("h1", {}, "Schedules"),
      h("p", {}, "Flows and commands on a cron clock (server local time). Audit findings go to triage.")),
      form ? null : h("button", { onclick: () => open("") }, "New schedule")),
    banners(),
    form && (!form.id || editing) ? scheduleForm(editing, choices) : null,
    h("section", { class: "panel" },
      schedules.length ? h("table", {},
        h("thead", {}, h("tr", {}, ["Schedule", "Cron", "On", "Next", "Last run", ""].map((label) => h("th", {}, label)))),
        h("tbody", {}, schedules.map((schedule) => {
          const last = schedule.last;
          return h("tr", {},
            h("td", {}, h("strong", {}, schedule.title), h("div", { class: "mono muted" }, schedule.command ?? `${schedule.def}(${Object.values(schedule.args).map((value) => JSON.stringify(value)).join(", ")})`)),
            h("td", {}, h("div", { class: "mono" }, schedule.cron), h("div", { class: "muted" }, describe(schedule.cron))),
            h("td", {}, toggle(schedule.title, schedule.enabled, (on) => attempt(() => saved(`/schedules/${schedule.id}`, { enabled: on }), on ? "Enabled" : "Disabled"))),
            h("td", {}, schedule.running ? chip("running", "run", true) : schedule.enabled ? (schedule.next_run_at ? h("span", { title: clock(schedule.next_run_at) }, until(schedule.next_run_at)) : "paused") : h("span", { class: "muted" }, "off")),
            h("td", {}, last
              ? h("div", {}, h("div", { class: "row" }, chip(last.status, RUN_TONE[last.status] ?? "bad"), last.findings === undefined ? null : h("span", {}, `${last.findings} finding(s), ${last.filed} new`), h("span", { class: "muted" }, ago(last.at))),
                  h("div", { class: "muted clip" }, last.summary.slice(0, 220)))
              : h("span", { class: "muted" }, "never")),
            h("td", {}, h("div", { class: "row" },
              schedule.running ? null : h("button", { class: "small", onclick: () => attempt(() => api(`/schedules/${schedule.id}/run`, {}), "Started") }, "Run now"),
              h("details", { class: "menu" }, h("summary", { "aria-label": `More for ${schedule.title}` }, "More"),
                h("button", { class: "small", "data-edit": schedule.id, onclick: () => open(schedule.id) }, "Edit"),
                h("button", { class: "small", "data-delete": schedule.id, onclick: () => {
                  if (confirm(`Delete the ${schedule.title} schedule?`)) attempt(() => saved(`/schedules/${schedule.id}/delete`, {}), "Schedule deleted");
                } }, "Delete")))),
          );
        })))
        : emptyState("No schedules.", h("button", { onclick: () => open("") }, "New schedule"))),
    h("section", { class: "panel" }, h("h2", {}, "Connectors"),
      h("p", { class: "muted" }, "Imports tracker issues for triage. Those by untrusted authors never merge without you."),
      connectors.length ? h("table", {},
        h("thead", {}, h("tr", {}, ["Source", "Selects", "On", "Next", "Last import", ""].map((label) => h("th", {}, label)))),
        h("tbody", {}, connectors.map((connector) => {
          const last = connector.last;
          return h("tr", {},
            h("td", {}, h("strong", {}, connector.type), h("div", { class: "mono muted" }, connector.project || "no project set")),
            h("td", {}, connector.label ? ["open issues labelled ", h("code", {}, connector.label)] : "every open issue",
              h("div", { class: "muted" }, connector.trusted_authors.length ? `trusted: ${connector.trusted_authors.join(", ")}` : "no trusted authors", connector.write_back ? " · comments back" : "")),
            h("td", {}, toggle(connector.type, connector.enabled, (on) => attempt(() => api(`/connectors/${connector.id}`, { enabled: on }), on ? "Enabled" : "Disabled"))),
            h("td", {}, connector.running ? chip("importing", "run", true) : connector.enabled ? (connector.next_run_at ? h("span", { title: clock(connector.next_run_at) }, until(connector.next_run_at)) : "paused") : h("span", { class: "muted" }, "off")),
            h("td", {}, last
              ? h("div", {}, h("div", { class: "row" }, chip(last.status, RUN_TONE[last.status] ?? "bad"), h("span", {}, `${last.found} issue(s), ${last.filed} new`), h("span", { class: "muted" }, ago(last.at))),
                  last.error ? h("div", { class: "muted clip" }, last.error.slice(0, 220)) : null)
              : h("span", { class: "muted" }, "never")),
            h("td", {}, connector.running || !connector.project ? null : h("button", { class: "small", onclick: () => attempt(() => api(`/connectors/${connector.id}/run`, {}), "Import started") }, "Import now")));
        })))
        : emptyState(["No connectors. Add one to factory.json, for example: ", h("code", {}, '"connectors": [{ "id": "issues", "type": "github", "label": "factory" }]')])),
  ]);
}
