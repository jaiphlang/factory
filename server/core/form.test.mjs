import assert from "node:assert/strict";
import { test } from "node:test";

import { checkForm, FORM_LIMITS } from "./form.mjs";

const radio = { id: "db", label: "Which database?", type: "radio", options: ["Postgres", "SQLite"], required: true };
const fields = [
  radio,
  { id: "checks", label: "Which checks?", type: "checkbox", options: ["unit", "e2e"], default: ["unit"] },
  { id: "tier", label: "Tier", type: "select", options: ["quick", "deep"], default: "deep" },
  { id: "notes", label: "Anything else?", type: "text", options: [] },
];

test("a valid form of every type is kept, with defaults filled in", () => {
  const { form, problem } = checkForm(JSON.stringify(fields));
  assert.equal(problem, "");
  assert.deepEqual(form, [
    { id: "db", label: "Which database?", type: "radio", options: ["Postgres", "SQLite"], required: true, default: "" },
    { id: "checks", label: "Which checks?", type: "checkbox", options: ["unit", "e2e"], required: false, default: ["unit"] },
    { id: "tier", label: "Tier", type: "select", options: ["quick", "deep"], required: false, default: "deep" },
    { id: "notes", label: "Anything else?", type: "text", options: [], required: false, default: "" },
  ]);
  assert.deepEqual(checkForm(fields).form, form, "an already parsed list is checked the same way");
});

test("no form is no form, and not a problem", () => {
  for (const raw of [undefined, null, "", "  ", "[]"]) assert.deepEqual(checkForm(raw), { form: null, problem: "" });
});

test("a form that breaks a rule is dropped with the reason", () => {
  const many = (count, make) => Array.from({ length: count }, (_, index) => make(index));
  const cases = [
    ["not json", /not JSON/],
    [JSON.stringify({ fields }), /not a list/],
    [[{ ...radio, type: "slider" }], /type "slider"/],
    [[{ ...radio, onclick: "x" }], /unknown keys: onclick/],
    [[radio, { ...radio }], /repeats the id db/],
    [[{ ...radio, id: "1 bad" }], /needs an id/],
    [[{ ...radio, id: "x".repeat(FORM_LIMITS.id + 1) }], /needs an id/],
    [[{ ...radio, label: "" }], /label is empty/],
    [[{ ...radio, label: "x".repeat(FORM_LIMITS.label + 1) }], /longer than 200/],
    [[{ ...radio, label: "Pick <b>one</b>" }], /looks like markup/],
    [[{ ...radio, label: "a &amp; b" }], /looks like markup/],
    [[{ ...radio, label: "two\nlines" }], /control character/],
    [[{ ...radio, options: ["Postgres", "<img src=x onerror=alert(1)>"] }], /option 2 looks like markup/],
    [[{ ...radio, options: ["only"] }], /at least 2 options/],
    [[{ ...radio, options: many(FORM_LIMITS.options + 1, (index) => `o${index}`) }], /more than 12 options/],
    [[{ ...radio, options: ["a", "a"] }], /repeats an option/],
    [[{ ...radio, required: "yes" }], /required is not true or false/],
    [[{ ...radio, default: "MySQL" }], /default is not one of its options/],
    [[{ ...fields[1], default: "unit" }], /default is not one of its options/],
    [[{ ...fields[3], options: ["a"] }], /takes no options/],
    [[{ ...fields[3], default: 3 }], /default is not text/],
    [many(FORM_LIMITS.fields + 1, (index) => ({ ...radio, id: `f${index}` })), /more than 8 fields/],
    [`[${" ".repeat(FORM_LIMITS.json)}]`, /longer than/],
    [["text"], /field 1 is not an object/],
  ];
  for (const [raw, reason] of cases) {
    const { form, problem } = checkForm(raw);
    assert.equal(form, null, `${JSON.stringify(raw).slice(0, 80)} is dropped`);
    assert.match(problem, reason);
  }
});

test("a single checkbox and plain punctuation are fine", () => {
  const { form } = checkForm([{ id: "ok", label: "Is a < b fine? (yes/no) & more", type: "checkbox", options: ["I agree"] }]);
  assert.equal(form[0].label, "Is a < b fine? (yes/no) & more");
});
