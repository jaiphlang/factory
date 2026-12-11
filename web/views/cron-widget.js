// The cron builder: a preset, a time, and day toggles, with the raw cron in
// an Advanced field kept in sync. A cron no preset expresses shows as
// "Custom" and is edited in the raw field.

import { clock } from "../lib/format.js";
import { buildCron, DAYS, describe, nextRuns, parseModel, PRESETS } from "../lib/cron.js";
import { h } from "../lib/dom.js";

const LABELS = { hourly: "Hourly", daily: "Daily", weekdays: "Weekdays", weekly: "Weekly", monthly: "Monthly" };
const CUSTOM = "custom";
const pad = (value) => String(value).padStart(2, "0");

// Returns { node, value(), raw, setZone() } where raw is the Advanced input
// and setZone(name) sets the time zone the next runs are counted in.
export function cronWidget(initial, onChange = () => {}, timeZone = "") {
  let zone = timeZone;
  let model = parseModel(initial) ?? { preset: "daily", minute: 0, hour: 2, days: [1], dom: 1 };
  let custom = parseModel(initial) === null && initial !== "";
  const raw = h("input", { type: "text", class: "mono", id: "cron-raw", "data-keep": "cron-raw", "aria-label": "Cron expression", value: initial || buildCron(model), autocomplete: "off" });
  const preset = h("select", { id: "cron-preset", "aria-label": "Repeats" },
    [...PRESETS, CUSTOM].map((name) => h("option", { value: name }, name === CUSTOM ? "Custom" : LABELS[name])));
  const time = h("input", { type: "time", id: "cron-time", "aria-label": "Time" });
  const minute = h("input", { type: "number", id: "cron-minute", min: "0", max: "59", "aria-label": "Minute past the hour" });
  const dom = h("input", { type: "number", id: "cron-dom", min: "1", max: "31", "aria-label": "Day of month" });
  const dayBoxes = DAYS.map((name, day) => h("input", { type: "checkbox", "aria-label": name, "data-day": String(day), onchange: (event) => {
    const days = new Set(model.days);
    if (event.target.checked) days.add(day);
    else days.delete(day);
    model = { ...model, days: [...days] };
    built();
  } }));
  const days = h("div", { class: "row", role: "group", "aria-label": "Days of the week" }, DAYS.map((name, day) => h("label", { class: "check" }, dayBoxes[day], name)));
  const summary = h("div", { class: "muted", role: "status" });
  const nodes = { time, minute, dom, days };

  function show() {
    const kind = custom ? CUSTOM : model.preset;
    preset.value = kind;
    time.value = `${pad(model.hour)}:${pad(model.minute)}`;
    minute.value = String(model.minute);
    dom.value = String(model.dom);
    dayBoxes.forEach((box, day) => { box.checked = model.days.includes(day); });
    time.hidden = kind === "hourly" || custom;
    minute.hidden = kind !== "hourly";
    dom.hidden = kind !== "monthly";
    days.hidden = kind !== "weekly";
    const text = raw.value.trim();
    const next = nextRuns(text, 3, new Date(), zone);
    summary.replaceChildren(document.createTextNode(`${describe(text)}${next.length ? `. Next: ${next.map((at) => clock(at.toISOString())).join(" · ")}` : ""}`));
  }

  // A control changed: rebuild the raw field from the model.
  function built() {
    custom = false;
    raw.value = buildCron(model);
    show();
    onChange(raw.value);
  }

  preset.addEventListener("change", () => {
    if (preset.value === CUSTOM) {
      custom = true;
      show();
      return;
    }
    model = { ...model, preset: preset.value };
    built();
  });
  time.addEventListener("change", () => {
    const [hour, min] = time.value.split(":").map(Number);
    if (Number.isNaN(hour) || Number.isNaN(min)) return;
    model = { ...model, hour, minute: min };
    built();
  });
  minute.addEventListener("change", () => {
    model = { ...model, minute: Math.min(59, Math.max(0, Number(minute.value) || 0)) };
    built();
  });
  dom.addEventListener("change", () => {
    model = { ...model, dom: Math.min(31, Math.max(1, Number(dom.value) || 1)) };
    built();
  });
  // The raw field drives the controls when it fits a preset.
  raw.addEventListener("input", () => {
    const parsed = parseModel(raw.value);
    if (parsed) model = parsed;
    custom = parsed === null;
    show();
    onChange(raw.value);
  });
  show();

  const node = h("div", { class: "cron-widget" },
    h("div", { class: "row" }, preset, time, minute, dom),
    days,
    summary,
    h("details", {}, h("summary", {}, "Advanced"), h("label", { for: "cron-raw" }, "Cron (minute hour day month weekday)"), raw));
  const setZone = (name) => { zone = name; show(); };
  return { node, raw, preset, nodes, setZone, value: () => raw.value.trim() };
}
