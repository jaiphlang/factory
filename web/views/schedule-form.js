// The add and edit form for one schedule. It sends only what the API takes
// (docs/schedules.md) and shows a refusal under the field it names.

import { api, awaitSave, Unauthorized } from "../lib/api.js";
import { clearFieldError, fieldError, h, toast } from "../lib/dom.js";
import { hooks, ui } from "../lib/state.js";
import { knownZone, zoneNames } from "../lib/cron.js";
import { cronWidget } from "./cron-widget.js";
import { commandButton } from "./parts.js";

const slug = (text) => text.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");

// The field a server message is about.
const target = (message) => (/time ?zone/i.test(message) ? "sched-zone"
  : /cron|minute|hour|day of|month/i.test(message) ? "cron-raw"
  : /worker/i.test(message) ? "sched-worker"
  : /flow|def|argument|takes|schedule a/i.test(message) ? "sched-flow"
  : /\bid\b|already exists|running|rename/i.test(message) ? "sched-id" : "sched-title");

// A change to factory.json: starts the save and waits until it is committed.
export async function saved(path, body) {
  const started = await api(path, body);
  const record = started.run_id ? await awaitSave(started.run_id) : { status: "succeeded" };
  if (record.status !== "succeeded") throw new Error(`Not saved: ${String(record.error ?? record.status).split("\n")[0]}`);
}

// `schedule` is the one being edited, or null when adding; `choices` is
// { flows: [{ name, params, agent }] }. A new schedule starts from
// ui.scheduleForm.preset when a suggestion opened the form. A schedule
// runs one flow, on the agent worker (the default, where agents run) or
// the host worker (no agent credential; tracker tokens and the factory's
// API, for an import).
export function scheduleForm(schedule, choices) {
  const draft = ui.scheduleForm;
  const start = schedule ?? draft.preset ?? {};
  const flowName = start.def ?? choices.flows[0]?.name ?? "";
  const zoneText = draft.timezone ?? start.timezone ?? "";
  const cron = cronWidget(draft.cron ?? start.cron ?? "0 2 * * *", (value) => { draft.cron = value; }, knownZone(zoneText) ? zoneText : "");
  // Empty is the server's local time; the server checks the name when it saves.
  const zone = h("input", { type: "text", id: "sched-zone", "data-keep": "sched-zone", list: "sched-zones", value: zoneText, autocomplete: "off", placeholder: "Server local time",
    oninput: () => { draft.timezone = zone.value; cron.setZone(knownZone(zone.value.trim()) ? zone.value.trim() : ""); } });
  const zones = h("datalist", { id: "sched-zones" }, zoneNames().map((name) => h("option", { value: name })));
  const flow = h("select", { id: "sched-flow", "aria-label": "Flow", "data-keep": "sched-flow", onchange: () => paintAction() },
    choices.flows.map((entry) => h("option", { value: entry.name, selected: entry.name === flowName }, entry.name)));
  flow.value = flowName;
  const worker = h("select", { id: "sched-worker", "aria-label": "Worker", "data-keep": "sched-worker" },
    h("option", { value: "agent", selected: start.worker !== "host" }, "Agent worker"),
    h("option", { value: "host", selected: start.worker === "host" }, "Host worker"));
  worker.value = start.worker === "host" ? "host" : "agent";
  const params = h("div", {});
  const note = h("div", { class: "hint" }, "");
  const title = h("input", { type: "text", id: "sched-title", "data-keep": "sched-title", value: start.title ?? "", autocomplete: "off" });
  const id = h("input", { type: "text", id: "sched-id", "data-keep": "sched-id", value: start.id ?? "", autocomplete: "off", placeholder: "from the title" });
  const enabled = h("input", { type: "checkbox", id: "sched-enabled", onchange: () => { draft.enabled = enabled.checked; } });
  enabled.checked = draft.enabled ?? start.enabled ?? true;
  const failure = h("div", { class: "field-error", role: "alert", });
  failure.hidden = true;

  function paintAction() {
    const chosen = choices.flows.find((entry) => entry.name === flow.value);
    const given = start.def === flow.value ? start.args ?? {} : {};
    // Ship runs where the Ship button does.
    worker.hidden = flow.value === "ship";
    note.textContent = flow.value === "ship" ? "" : chosen?.agent ? "Calls an agent: waits for capacity and counts against the daily budget" : "Calls no agent: starts on time and is free";
    params.replaceChildren(...(chosen ? chosen.params.map((name) => h("div", { class: "field" },
      h("label", { for: `arg-${name}` }, name),
      h("input", { type: "text", id: `arg-${name}`, "data-arg": name, "data-keep": `sched-arg-${name}`, value: given[name] ?? "", autocomplete: "off" }))) : []));
  }
  paintAction();

  async function submit(event) {
    event.preventDefault();
    failure.hidden = true;
    for (const node of [title, id, flow, worker, cron.raw, zone]) clearFieldError(node);
    const args = Object.fromEntries(params.querySelectorAll("input").filter((node) => node.value.trim()).map((node) => [node.attrs["data-arg"], node.value.trim()]));
    const body = { title: title.value.trim(), cron: cron.value(), def: flow.value, args, enabled: enabled.checked };
    // An empty field sends nothing when adding, and clears a saved zone when editing.
    if (zone.value.trim()) body.timezone = zone.value.trim();
    else if (schedule?.timezone) body.timezone = null;
    // The agent worker is the default: only host is sent, and an edit back to agent clears it.
    if (flow.value !== "ship" && (worker.value === "host" || schedule?.worker === "host")) body.worker = worker.value;
    const wanted = id.value.trim() || slug(title.value);
    if (!schedule) body.id = wanted;
    else if (id.value.trim() && id.value.trim() !== schedule.id) body.id = id.value.trim();
    try {
      await saved(schedule ? `/schedules/${schedule.id}` : "/schedules", body);
    } catch (error) {
      if (error instanceof Unauthorized) return hooks.login();
      // A refusal of an argument starts with the argument's name.
      const arg = params.querySelectorAll("input").find((node) => error.message.startsWith(`${node.attrs["data-arg"]} `));
      const field = arg ?? [title, id, flow, worker, cron.raw, zone].find((node) => node.attrs.id === target(error.message));
      if (field && !field.hidden) fieldError(field, error.message);
      else {
        failure.textContent = error.message;
        failure.hidden = false;
      }
      return undefined;
    }
    ui.scheduleForm = null;
    toast(schedule ? "Schedule saved" : "Schedule added");
    return hooks.refresh(true);
  }

  const cancel = () => { ui.scheduleForm = null; hooks.redraw(); };
  // Esc is for a form that holds nothing new: any edit (even to the cron) leaves Cancel to the mouse.
  const texts = () => [...[title, id, worker, cron.raw, zone, ...params.querySelectorAll("input")].map((node) => node.value), enabled.checked];
  const untouched = JSON.stringify(texts());
  const form = h("form", { class: "panel", onsubmit: submit },
    h("h2", {}, schedule ? `Edit ${schedule.title}` : "New schedule"),
    h("div", { class: "field" }, h("label", { for: "sched-title" }, "Title"), title),
    h("div", { class: "field" }, h("label", { for: "sched-id" }, "Id"), id),
    h("div", { class: "field" }, h("label", { for: "sched-flow" }, "Flow"), h("div", { class: "row" }, flow, worker), note, params),
    h("div", { class: "field" }, h("label", { for: "cron-preset" }, "When"), cron.node),
    h("div", { class: "field" }, h("label", { for: "sched-zone" }, "Time zone"), zone, zones,
      h("div", { class: "hint" }, "The clock the schedule follows, like UTC or Europe/Warsaw. Empty follows the server's clock.")),
    h("div", { class: "field" }, h("label", { class: "check" }, enabled, " Enabled")),
    failure,
    h("div", { class: "row gap-top actions" },
      h("button", { type: "submit", class: "primary", "data-primary": "" }, "Save"),
      commandButton({ type: "button", "data-cancel": "", onclick: cancel }, "Cancel", "cancel")));
  form.dirty = () => JSON.stringify(texts()) !== untouched;
  return form;
}
