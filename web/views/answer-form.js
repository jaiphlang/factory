// The form triage may attach to its question: radio buttons, checkboxes, a
// select and short text, drawn from the issue's `form`. Every label and
// option comes from an agent, so each is a text node made by h(). Sending
// turns the answers into "- Label: value" lines and goes through the same
// answer action as a typed reply.

import { clearFieldError, fieldError, h } from "../lib/dom.js";

const TYPES = ["radio", "checkbox", "select", "text"];
const NONE = "(no answer)";
// What the human picked, by issue id with the form it answers, so a poll
// redraw keeps it.
const drafts = new Map();

const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
const usable = (form) => (Array.isArray(form) ? form.filter((field) => field && TYPES.includes(field.type) && field.id) : []);
const optionsOf = (field) => (Array.isArray(field.options) ? field.options.map(String) : []);

// What the agent recommends for a choice field: the options it names that
// still exist, and its reason. Advice only; nothing is preselected from it.
function adviceOf(field) {
  if (field.type === "text") return { picks: [], why: "" };
  const options = optionsOf(field);
  const named = Array.isArray(field.recommended) ? field.recommended : [field.recommended];
  const picks = named.map(String).filter((value) => options.includes(value));
  return { picks, why: picks.length ? oneLine(field.why) : "" };
}

// A field's value: what was picked if it is still an option, else the default.
function valueOf(field, answers) {
  const picked = answers?.[field.id] ?? field.default;
  const options = optionsOf(field);
  if (field.type === "checkbox") return (Array.isArray(picked) ? picked : []).map(String).filter((value) => options.includes(value));
  if (field.type === "text") return String(picked ?? "");
  return options.includes(String(picked ?? "")) ? String(picked) : "";
}

const answered = (field, answers) => {
  const value = valueOf(field, answers);
  return Array.isArray(value) ? value.length > 0 : value.trim() !== "";
};

// The fields that are required and have no answer.
export function missing(form, answers) {
  return usable(form).filter((field) => field.required && !answered(field, answers)).map((field) => field.id);
}

// The answer as triage reads it: one "- Label: value" line per field, then
// the comment, if any, after a blank line.
export function answerText(form, answers, comment = "") {
  const lines = usable(form).map((field) => {
    const value = valueOf(field, answers);
    const shown = oneLine(Array.isArray(value) ? value.join(", ") : value) || NONE;
    const label = oneLine(field.label) || field.id;
    return `- ${label}${/[?:]$/.test(label) ? "" : ":"} ${shown}`;
  });
  return [lines.join("\n"), String(comment).trim()].filter(Boolean).join("\n\n");
}

// The form for an issue, or null when it has none. `answer(comment)` returns
// the text to send, or null after marking what is missing; `forget()` drops
// the draft once it is sent; `filled()` says whether any field has an answer,
// and `onchange` runs after each pick or keystroke.
export function answerForm(issue, onchange = () => {}) {
  const fields = usable(issue.form);
  if (fields.length === 0) return null;
  // A new question from triage starts a new draft.
  const shape = JSON.stringify(fields);
  if (drafts.get(issue.id)?.shape !== shape) drafts.set(issue.id, { shape, answers: {} });
  const { answers } = drafts.get(issue.id);
  const set = (field, value) => {
    answers[field.id] = value;
    onchange();
  };
  const name = (field) => `form-${issue.id}-${field.id}`;
  const optional = (field) => (field.required ? null : h("span", { class: "muted" }, " (optional)"));

  const controls = new Map();
  const choices = (field, type) => {
    const value = valueOf(field, answers);
    const advice = adviceOf(field);
    const box = h("fieldset", { class: "form-choice" }, h("legend", {}, oneLine(field.label), optional(field)),
      h("div", { class: "form-options" }, optionsOf(field).map((option) =>
        h("label", { class: "check" },
          h("input", { type, name: name(field), value: option, checked: type === "radio" ? value === option : value.includes(option), onchange: () => {
            const picked = [...box.querySelectorAll("input")].filter((input) => input.checked).map((input) => input.value);
            set(field, type === "radio" ? picked[0] ?? "" : picked);
          } }),
          oneLine(option),
          advice.picks.includes(option) ? h("span", { class: "badge recommended" }, "Recommended") : null))),
        advice.why ? h("div", { class: "muted form-why" }, advice.why) : null);
    return box;
  };
  const drawField = (field) => {
    if (field.type === "radio" || field.type === "checkbox") {
      const box = choices(field, field.type);
      controls.set(field.id, box);
      return box;
    }
    const value = valueOf(field, answers);
    const control = field.type === "select"
      ? h("select", { id: name(field), onchange: (event) => set(field, event.target.value) },
          h("option", { value: "" }, "Choose…"),
          optionsOf(field).map((option) => h("option", { value: option, selected: value === option }, oneLine(option))))
      : h("input", { type: "text", id: name(field), maxlength: "500", value, oninput: (event) => set(field, event.target.value) });
    if (field.type === "select") control.value = value;
    controls.set(field.id, control);
    const advice = adviceOf(field);
    const note = advice.picks.length
      ? h("div", { class: "form-why" }, h("span", { class: "badge recommended" }, "Recommended"), ` ${oneLine(advice.picks[0])}`,
          advice.why ? h("span", { class: "muted" }, ` – ${advice.why}`) : null)
      : null;
    return h("div", { class: "field" }, h("label", { for: name(field) }, oneLine(field.label), optional(field)), control, note);
  };

  const node = h("div", { class: "answer-form" }, fields.map(drawField));
  return {
    node,
    answer(comment) {
      for (const control of controls.values()) clearFieldError(control);
      const typed = String(comment ?? "").trim();
      // A written answer stands in for the form; without one, every
      // required field needs an answer and at least one field must have one.
      const gaps = typed ? [] : missing(fields, answers);
      if (!typed && gaps.length === 0 && !fields.some((field) => answered(field, answers))) gaps.push(fields[0].id);
      if (gaps.length) {
        for (const id of gaps) fieldError(controls.get(id), "Pick or type an answer, or write your own answer below");
        const first = controls.get(gaps[0]);
        (first.querySelector("input") ?? first).focus();
        return null;
      }
      return answerText(fields, answers, typed);
    },
    // Whether any field holds an answer, a default included.
    filled: () => fields.some((field) => answered(field, answers)),
    forget: () => drafts.delete(issue.id),
  };
}
