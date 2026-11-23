// Schedules and connectors: what the factory starts by itself.

import { api, attempt, awaitSave } from "../lib/api.js";
import { emptyState, fieldError, h } from "../lib/dom.js";
import { ago, chip, clock, RUN_TONE, until } from "../lib/format.js";
import { paint, ui } from "../lib/state.js";
import { banners } from "./chrome.js";

const toggle = (name, on, change) =>
  h("input", { type: "checkbox", checked: on, "aria-label": `${name} enabled`, onchange: (event) => change(event.target.checked) });

export async function schedulesView() {
  const [status, { schedules }, { connectors }] = await Promise.all([api("/status"), api("/schedules"), api("/connectors")]);
  ui.status = status;
  paint([schedules, connectors, status.paused], () => [
    h("div", { class: "head" }, h("div", {}, h("h1", {}, "Schedules"),
      h("p", {}, "Read-only audits on a cron clock (server local time). Each finding goes to triage."))),
    banners(),
    h("section", { class: "panel" },
      schedules.length ? h("table", {},
        h("thead", {}, h("tr", {}, ["Audit", "Cron", "On", "Next", "Last run", ""].map((label) => h("th", {}, label)))),
        h("tbody", {}, schedules.map((schedule) => {
          const last = schedule.last;
          const save = async (event) => {
            const input = event.target;
            if (input.value.trim() === schedule.cron) return;
            try {
              const started = await api(`/schedules/${schedule.id}`, { cron: input.value.trim() });
              const record = started.run_id ? await awaitSave(started.run_id) : { status: "succeeded" };
              if (record.status !== "succeeded") throw new Error(`not saved: ${String(record.error ?? record.status).split("\n")[0]}`);
              attempt(async () => {}, "Schedule saved to factory.json");
            } catch (error) {
              fieldError(input, error.message);
            }
          };
          return h("tr", {},
            h("td", {}, h("strong", {}, schedule.title), h("div", { class: "mono muted" }, schedule.command ?? `${schedule.def}(${Object.values(schedule.args).map((value) => JSON.stringify(value)).join(", ")})`)),
            h("td", {}, h("input", { type: "text", class: "mono cron", value: schedule.cron, "data-keep": `cron-${schedule.id}`, "aria-label": `Cron for ${schedule.title}`, onchange: save })),
            h("td", {}, toggle(schedule.title, schedule.enabled, (on) => attempt(async () => {
              const started = await api(`/schedules/${schedule.id}`, { enabled: on });
              const record = started.run_id ? await awaitSave(started.run_id) : { status: "succeeded" };
              if (record.status !== "succeeded") throw new Error(`not saved: ${String(record.error ?? record.status).split("\n")[0]}`);
            }, on ? "Enabled" : "Disabled"))),
            h("td", {}, schedule.running ? chip("running", "run", true) : schedule.enabled ? (schedule.next_run_at ? h("span", { title: clock(schedule.next_run_at) }, until(schedule.next_run_at)) : "paused") : h("span", { class: "muted" }, "off")),
            h("td", {}, last
              ? h("div", {}, h("div", { class: "row" }, chip(last.status, RUN_TONE[last.status] ?? "bad"), last.findings === undefined ? null : h("span", {}, `${last.findings} finding(s), ${last.filed} new`), h("span", { class: "muted" }, ago(last.at))),
                  h("div", { class: "muted clip" }, last.summary.slice(0, 220)))
              : h("span", { class: "muted" }, "never")),
            h("td", {}, schedule.running ? null : h("button", { class: "small", onclick: () => attempt(() => api(`/schedules/${schedule.id}/run`, {}), "Audit started") }, "Run now")),
          );
        })))
        : emptyState(`No schedules. Add some to ${status.config_file}.`)),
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
