// The form triage may attach to a question: a short list of fields the
// requester answers by clicking. It comes from an agent, so it is checked
// strictly and kept only when every part of it is valid; anything else is
// dropped and the question stays free text.

export const FORM_TYPES = ["radio", "checkbox", "select", "text"];
export const FORM_LIMITS = { fields: 8, options: 12, id: 40, label: 200, option: 120, text: 500, why: 300, json: 12000 };

const FIELD_KEYS = ["id", "label", "type", "options", "required", "default", "recommended", "why"];
const ID = /^[a-z][a-z0-9_-]*$/i;
// Markup, or a character that has no place in a one-line label.
const MARKUP = /<[a-z!/?]|&#?\w+;/i;
const CONTROL = /[\u0000-\u001f\u007f]/;

class FormProblem extends Error {}
const fail = (message) => {
  throw new FormProblem(message);
};

function plainText(value, what, max) {
  if (typeof value !== "string") fail(`${what} is not text`);
  const text = value.trim();
  if (!text) fail(`${what} is empty`);
  if (text.length > max) fail(`${what} is longer than ${max} characters`);
  if (CONTROL.test(text)) fail(`${what} has a control character`);
  if (MARKUP.test(text)) fail(`${what} looks like markup`);
  return text;
}

// The agent's advice on a choice: one option (a list of options for a
// checkbox) and the reason. Advice that does not check out is dropped on its
// own; the field and the form stay. A reason longer than the limit is cut.
function checkAdvice(field, options) {
  if (field.recommended === undefined || field.recommended === null || field.recommended === "") return {};
  const picked = field.type === "checkbox" ? field.recommended : [field.recommended];
  if (!Array.isArray(picked) || picked.length === 0 || picked.some((value) => !options.includes(value))) return {};
  let why = "";
  if (field.why !== undefined && field.why !== null && String(field.why).trim() !== "") {
    try {
      why = plainText(typeof field.why === "string" ? field.why.slice(0, FORM_LIMITS.why * 4) : field.why, "why", FORM_LIMITS.why * 4);
    } catch {
      return {};
    }
    why = why.slice(0, FORM_LIMITS.why).trim();
  }
  const recommended = field.type === "checkbox" ? [...new Set(picked)] : picked[0];
  return why ? { recommended, why } : { recommended };
}

function checkField(field, index, seen) {
  const where = `field ${index + 1}`;
  if (!field || typeof field !== "object" || Array.isArray(field)) fail(`${where} is not an object`);
  const extra = Object.keys(field).filter((key) => !FIELD_KEYS.includes(key));
  if (extra.length) fail(`${where} has unknown keys: ${extra.join(", ")}`);
  if (typeof field.id !== "string" || !ID.test(field.id) || field.id.length > FORM_LIMITS.id) fail(`${where} needs an id of letters, digits, - and _`);
  if (seen.has(field.id)) fail(`${where} repeats the id ${field.id}`);
  seen.add(field.id);
  const label = plainText(field.label, `${where} label`, FORM_LIMITS.label);
  if (!FORM_TYPES.includes(field.type)) fail(`${where} has type ${JSON.stringify(field.type)}; allowed: ${FORM_TYPES.join(", ")}`);
  if (field.required !== undefined && typeof field.required !== "boolean") fail(`${where} required is not true or false`);
  const required = field.required === true;

  if (field.type === "text") {
    if (field.options !== undefined && !(Array.isArray(field.options) && field.options.length === 0)) fail(`${where} is text and takes no options`);
    if (field.default !== undefined && typeof field.default !== "string") fail(`${where} default is not text`);
    const fallback = field.default === undefined || field.default.trim() === "" ? "" : plainText(field.default, `${where} default`, FORM_LIMITS.text);
    return { id: field.id, label, type: "text", options: [], required, default: fallback };
  }

  const least = field.type === "checkbox" ? 1 : 2;
  if (!Array.isArray(field.options) || field.options.length < least) fail(`${where} needs at least ${least} options`);
  if (field.options.length > FORM_LIMITS.options) fail(`${where} has more than ${FORM_LIMITS.options} options`);
  const options = field.options.map((option, at) => plainText(option, `${where} option ${at + 1}`, FORM_LIMITS.option));
  if (new Set(options).size !== options.length) fail(`${where} repeats an option`);

  let fallback = field.type === "checkbox" ? [] : "";
  if (field.default !== undefined && field.default !== "" && field.default !== null) {
    const picked = field.type === "checkbox" ? field.default : [field.default];
    if (!Array.isArray(picked) || picked.some((value) => !options.includes(value))) fail(`${where} default is not one of its options`);
    fallback = field.type === "checkbox" ? [...new Set(picked)] : picked[0];
  }
  return { id: field.id, label, type: field.type, options, required, default: fallback, ...checkAdvice(field, options) };
}

// Checks a form as triage returned it: a JSON array of fields, as text or
// already parsed. Returns { form, problem }: the normalized fields, or null
// with the reason ("" when there was no form at all).
export function checkForm(raw) {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return { form: null, problem: "" };
  try {
    let fields = raw;
    if (typeof raw === "string") {
      if (raw.length > FORM_LIMITS.json) fail(`it is longer than ${FORM_LIMITS.json} characters`);
      try {
        fields = JSON.parse(raw);
      } catch {
        fail("it is not JSON");
      }
    } else if (JSON.stringify(raw).length > FORM_LIMITS.json) {
      fail(`it is longer than ${FORM_LIMITS.json} characters`);
    }
    if (!Array.isArray(fields)) fail("it is not a list of fields");
    if (fields.length === 0) return { form: null, problem: "" };
    if (fields.length > FORM_LIMITS.fields) fail(`it has more than ${FORM_LIMITS.fields} fields`);
    const seen = new Set();
    return { form: fields.map((field, index) => checkField(field, index, seen)), problem: "" };
  } catch (error) {
    if (error instanceof FormProblem) return { form: null, problem: error.message };
    throw error;
  }
}
