// The add and edit form for one schedule. It sends only what the API takes
// (docs/schedules.md) and shows a refusal under the field it names.

import { api, awaitSave, Unauthorized } from "../lib/api.js";
import { clearFieldError, fieldError, h, toast } from "../lib/dom.js";
import { hooks, ui } from "../lib/state.js";
import { cronWidget } from "./cron-widget.js";
import { commandButton } from "./parts.js";

const slug = (text) => text.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");

// The field a server message is about.
const target = (message) => (/cron|minute|hour|day of|month/i.test(message) ? "cron-raw"
  : /command/i.test(message) ? "sched-command"
  : /flow|def|argument|takes|schedule a/i.test(message) ? "sched-flow"
  : /\bid\b|already exists|running|rename/i.test(message) ? "sched-id" : "sched-title");

// A change to factory.json: starts the save and waits until it is committed.
export async function saved(path, body) {
  const started = await api(path, body);
  const record = started.run_id ? await awaitSave(started.run_id) : { status: "succeeded" };
  if (record.status !== "succeeded") throw new Error(`Not saved: ${String(record.error ?? record.status).split("\n")[0]}`);
}

// `schedule` is the one being edited, or null when adding; `choices` is
// { flows: [{ name, params }], commands }. A new schedule starts from
// ui.scheduleForm.preset when a suggestion opened the form.
export function scheduleForm(schedule, choices) {
  const draft = ui.scheduleForm;
  const start = schedule ?? draft.preset ?? {};
  const mode = start.command !== undefined || (!start.def && !choices.flows.length) ? "command" : "flow";
  const flowName = start.def ?? choices.flows[0]?.name ?? "";
  const cron = cronWidget(draft.cron ?? start.cron ?? "0 2 * * *", (value) => { draft.cron = value; });
  const kind = h("select", { id: "sched-kind", "aria-label": "Action", onchange: () => paintAction() },
    h("option", { value: "flow", selected: mode === "flow" }, "Flow"),
    choices.commands || mode === "command" ? h("option", { value: "command", selected: mode === "command" }, "Command") : null);
  const flow = h("select", { id: "sched-flow", "aria-label": "Flow", "data-keep": "sched-flow", onchange: () => paintAction() },
    choices.flows.map((entry) => h("option", { value: entry.name, selected: entry.name === flowName }, entry.name)));
  flow.value = flowName;
  kind.value = mode;
  const command = h("textarea", { id: "sched-command", "aria-label": "Command", rows: "2", class: "mono", "data-keep": "sched-command" }, "");
  command.value = start.command ?? "";
  const params = h("div", {});
  const note = h("div", { class: "hint" }, "Runs in the worker sandbox, in a scratch clone");
  const title = h("input", { type: "text", id: "sched-title", "data-keep": "sched-title", value: start.title ?? "", autocomplete: "off" });
  const id = h("input", { type: "text", id: "sched-id", "data-keep": "sched-id", value: start.id ?? "", autocomplete: "off", placeholder: "from the title" });
  const enabled = h("input", { type: "checkbox", id: "sched-enabled", onchange: () => { draft.enabled = enabled.checked; } });
  enabled.checked = draft.enabled ?? start.enabled ?? true;
  const failure = h("div", { class: "field-error", role: "alert", });
  failure.hidden = true;

  function paintAction() {
    const isFlow = kind.value === "flow";
    flow.hidden = !isFlow;
    params.hidden = !isFlow;
    command.hidden = isFlow;
    note.hidden = isFlow;
    const chosen = choices.flows.find((entry) => entry.name === flow.value);
    const given = start.def === flow.value ? start.args ?? {} : {};
    params.replaceChildren(...(isFlow && chosen ? chosen.params.map((name) => h("div", { class: "field" },
      h("label", { for: `arg-${name}` }, name),
      h("input", { type: "text", id: `arg-${name}`, "data-arg": name, "data-keep": `sched-arg-${name}`, value: given[name] ?? "", autocomplete: "off" }))) : []));
  }
  paintAction();

  async function submit(event) {
    event.preventDefault();
    failure.hidden = true;
    for (const node of [title, id, flow, command, cron.raw]) clearFieldError(node);
    const isFlow = kind.value === "flow";
    const args = Object.fromEntries(params.querySelectorAll("input").filter((node) => node.value.trim()).map((node) => [node.attrs["data-arg"], node.value.trim()]));
    const body = { title: title.value.trim(), cron: cron.value(), ...(isFlow ? { def: flow.value, args } : { command: command.value.trim() }), enabled: enabled.checked };
    const wanted = id.value.trim() || slug(title.value);
    if (!schedule) body.id = wanted;
    else if (id.value.trim() && id.value.trim() !== schedule.id) body.id = id.value.trim();
    try {
      await saved(schedule ? `/schedules/${schedule.id}` : "/schedules", body);
    } catch (error) {
      if (error instanceof Unauthorized) return hooks.login();
      // A refusal of an argument starts with the argument's name.
      const arg = params.querySelectorAll("input").find((node) => error.message.startsWith(`${node.attrs["data-arg"]} `));
      const field = arg ?? [title, id, flow, command, cron.raw].find((node) => node.attrs.id === target(error.message));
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

  const cancel = () => { ui.scheduleForm = null; hooks.refresh(true); };
  // Esc is for a form that holds nothing new: any edit (even to the cron) leaves Cancel to the mouse.
  const texts = () => [...[title, id, command, cron.raw, ...params.querySelectorAll("input")].map((node) => node.value), enabled.checked];
  const untouched = JSON.stringify(texts());
  const form = h("form", { class: "panel", onsubmit: submit },
    h("h2", {}, schedule ? `Edit ${schedule.title}` : "New schedule"),
    h("div", { class: "field" }, h("label", { for: "sched-title" }, "Title"), title),
    h("div", { class: "field" }, h("label", { for: "sched-id" }, "Id"), id),
    h("div", { class: "field" }, h("label", { for: "sched-kind" }, "Action"), h("div", { class: "row" }, kind, flow), command, note, params),
    h("div", { class: "field" }, h("label", { for: "cron-preset" }, "When"), cron.node),
    h("div", { class: "field" }, h("label", { class: "check" }, enabled, " Enabled")),
    failure,
    h("div", { class: "row gap-top actions" },
      h("button", { type: "submit", class: "primary", "data-primary": "" }, "Save"),
      commandButton({ type: "button", "data-cancel": "", onclick: cancel }, "Cancel", "cancel")));
  form.dirty = () => JSON.stringify(texts()) !== untouched;
  return form;
}
