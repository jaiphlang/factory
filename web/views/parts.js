// Pieces more than one page shows.

import { Unauthorized, api, attempt, awaitSave } from "../lib/api.js";
import { clearImage, encodeImage, MODES, savedImage, savedMode, saveImage, saveMode } from "../lib/background-image.js";
import { clearFieldError, fieldError, h, toast } from "../lib/dom.js";
import { chip, confidenceChip, PRIORITIES, priorityChip, priorityRank, prose, qualityChip, safetyChip, scoreGapChip, shippedChip, STAGE_NAMES, STATE, stateChip, statesAt } from "../lib/format.js";
import { ariaKeys, hintFor, isMac, STATION_KEYS, underlineKey } from "../lib/shortcuts.js";
import { hooks, ui } from "../lib/state.js";

// Saves a setting. The repository path commits factory.json; this machine
// writes state/local.json and does not. A failure stays under the control
// that was changed, and what the person typed stays in it.
export async function saveSetting(patch, field) {
  clearFieldError(field);
  try {
    const data = await api("/settings", patch);
    if (data.commit === false) {
      toast(patch.reset ? "Reset to the repository default." : "Saved on this machine.");
      await hooks.refresh(true);
      return true;
    }
    const record = data.run_id ? await awaitSave(data.run_id) : { status: "succeeded" };
    if (record.status !== "succeeded") throw new Error(`not saved: ${String(record.error ?? record.status).split("\n")[0]}`);
    toast("Saved to factory.json");
    await hooks.refresh(true);
    return true;
  } catch (error) {
    if (error instanceof Unauthorized) hooks.login();
    else fieldError(field, error.message);
    return false;
  }
}

export { annotatedPlan } from "./annotate.js";
export { answerForm } from "./answer-form.js";

// The stations, left to right: a key for the address, the name, the states
// an issue is in while it is there (STATE in lib/format.js says which), and
// what happens there. New holds no issue: it opens a new one. Shipping is
// the Ready to ship panel, not a station.
const CAPTIONS = {
  triage: "agent plans, you answer",
  plan: "you approve",
  build: "agent writes a patch",
  review: "agent reviews, you approve",
  integrate: "replays, tests once and lands",
  done: "committed",
};
export const STATIONS = STAGE_NAMES.map(([key, label]) => ({
  key, label, states: statesAt(key), caption: CAPTIONS[key] ?? "",
  href: key === "new" ? null : `#/issues/${key}`,
}));

// Addresses of stations the line no longer has, kept so old links open
// the station that took their issues over.
export const OLD_STATION_HREFS = { check: "integrate", land: "integrate" };

// Done and Closed only count what changed in the last 7 days.
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
const RECENT_ONLY = ["done", "closed"];

// The issues at one station; Done and Closed keep only the recent ones.
function stationOf(issue) {
  if (issue.state !== "attention") return STATE[issue.state]?.[2];
  return STATE[issue.failed_from]?.[2] || "triage";
}

export function issuesAt(station, issues, now = Date.now()) {
  const here = issues.filter((issue) => stationOf(issue) === station.key);
  return RECENT_ONLY.includes(station.key) ? here.filter((issue) => now - Date.parse(issue.updated_at) <= RECENT_MS) : here;
}

// A delegated issue is being worked on by a child factory.
const RUNNING = ["triaging", "building", "delegated", "reviewing", "merging", "landing"];
const YOURS = ["needs_info", "plan_review", "review", "attention"];
const QUEUES = ["queued", "ready", "built", "reviewed", "approved"];

function ordinal(n) {
  return n === 1 ? "next" : `${n}${n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th"} in line`;
}

// Why each issue is where it is: an agent works on it ("running"), it waits
// for you ("yours"), for another issue ("blocked"), or for a slot
// ("queued", with its place in line). wait_kind from the API wins when set.
// Turns follow the factory's order within each waiting state: by priority
// for triage, build, agent review and check, then oldest first.
export const lineOrder = (a, b) => takenFirst(a) - takenFirst(b) || String(a.created_at).localeCompare(String(b.created_at));
const takenFirst = (issue) => (["queued", "ready", "built", "reviewed"].includes(issue.state) ? priorityRank(issue) : 0);

export function positions(issues) {
  const byId = new Map(issues.map((issue) => [issue.id, issue]));
  const turns = new Map();
  const out = new Map();
  for (const issue of [...issues].sort(lineOrder)) {
    const dependency = issue.after ? byId.get(issue.after) : null;
    let place = { tone: issue.state === "done" ? "done" : "", note: "" };
    if (RUNNING.includes(issue.state)) place = { tone: "running", note: "" };
    else if (YOURS.includes(issue.state)) place = { tone: "yours", note: "" };
    else if (issue.wait_kind === "blocked" || (issue.state === "ready" && dependency && dependency.state !== "done")) {
      const other = dependency?.id ?? issue.after;
      place = { tone: "blocked", note: other ? `after ${other}` : "" };
    } else if (QUEUES.includes(issue.state)) {
      const turn = (turns.get(issue.state) ?? 0) + 1;
      turns.set(issue.state, turn);
      place = { tone: "queued", note: ordinal(turn) };
    }
    out.set(issue.id, place);
  }
  return out;
}

// The row's line for a delegated issue: the child and that issue's state.
function delegatedLine(issue) {
  const record = issue.delegated;
  if (issue.state !== "delegated" || !record?.issue) return "";
  const label = STATE[record.state]?.[0] ?? record.state;
  return `Delegated to ${record.child} as ${record.issue}${label ? ` · ${label}` : ""}`;
}

// The child a part is for, before it has been filed there.
function forChild(issue) {
  if (!issue.child || (issue.state === "delegated" && issue.delegated?.issue)) return "";
  return `for ${issue.child}`;
}

// One issue as a row in a list, with an optional note on its place in line.
// The options are an object so `list.map(issueItem)` passes nothing by index.
export function issueItem(issue, options) {
  const note = typeof options === "object" && options ? options.note ?? "" : "";
  const stats = issue.patch ? `${issue.patch.files} file(s) +${issue.patch.insertions} −${issue.patch.deletions}` : "";
  return h("a", { class: "item", href: `#/issue/${issue.id}` },
    h("span", { class: "id" }, issue.id),
    h("span", {},
      h("div", { class: "title" }, issue.title),
      h("div", { class: "sub" }, [issue.error || issue.summary || issue.source, issue.parent ? `part of ${issue.parent}` : "", forChild(issue), delegatedLine(issue), !issue.waiting && issue.hold ? issue.hold : "", issue.waiting || (issue.after && issue.state === "ready" && !note ? `waits for ${issue.after}` : ""), stats].filter(Boolean).join(" · "))),
    h("span", { class: "row" },
      issue.type === "flows" ? chip("workflow edit", "agent") : null,
      issue.external ? chip(`${issue.external.type} #${issue.external.id}`) : null,
      priorityChip(issue.priority),
      safetyChip(issue.safety),
      confidenceChip(issue.confidence, ui.status?.policy),
      qualityChip(issue.quality, ui.status?.policy),
      scoreGapChip(issue.confidence, issue.quality),
      note ? chip(note) : null,
      stateChip(issue.state),
      shippedChip(issue.shipped)));
}

// The priority as a picker, medium unless set. Give it a visible label.
export function prioritySelect(value, attrs = {}) {
  return h("select", attrs, PRIORITIES.map((key) =>
    h("option", { value: key, selected: key === (PRIORITIES.includes(value) ? value : "medium") }, key[0].toUpperCase() + key.slice(1))));
}

// The priority on the issue page: a tag with an arrow that opens a small menu
// of the other priorities while the issue is open, the plain tag once closed.
export function priorityField(issue) {
  if (["done", "rejected", "reverted", "split"].includes(issue.state)) return priorityChip(issue.priority);
  const current = PRIORITIES.includes(issue.priority) ? issue.priority : "medium";
  const tag = priorityChip(current);
  tag.append(h("span", { class: "caret", "aria-hidden": "true" }, "▾"));
  const trigger = h("button", { type: "button", class: "priority-trigger", "aria-haspopup": "menu", "aria-expanded": "false",
    "aria-label": `Priority: ${current}. Change priority` }, tag);
  const menu = h("div", { class: "priority-menu", role: "menu", hidden: true },
    PRIORITIES.filter((key) => key !== current).map((key) =>
      h("button", { type: "button", role: "menuitem", onclick: () => {
        close();
        attempt(() => api(`/issues/${issue.id}/action`, { action: "priority", priority: key }), "Priority saved");
      } }, "Change to ", priorityChip(key))));
  const outside = (event) => { if (!wrap.contains(event.target)) close(); };
  const escape = (event) => { if (event.key === "Escape") { close(); trigger.focus(); } };
  function close() {
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    document.removeEventListener("click", outside);
    document.removeEventListener("keydown", escape);
  }
  trigger.addEventListener("click", () => {
    if (!menu.hidden) return close();
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    document.addEventListener("click", outside);
    document.addEventListener("keydown", escape);
    menu.querySelector("button")?.focus();
  });
  const wrap = h("span", { class: "priority-field" }, trigger, menu);
  return wrap;
}

// Links to the issues triage connected this one to, and the child factory's
// issue: one line each, shown only when it applies.
export function related(issue) {
  const { parent, after, blocks } = issue.related;
  const child = issue.delegated?.issue ? issue.delegated : null;
  const link = (other) => h("a", { href: `#/issue/${other.id}` }, other.id, " ", other.title);
  const line = (label, ...content) => h("div", {}, h("span", { class: "muted" }, `${label} `), content);
  const lines = [
    parent ? line("Split from", link(parent)) : null,
    issue.child && !child ? line("For", issue.child) : null,
    after ? line("Depends on", link(after), " ", stateChip(after.state)) : null,
    blocks.length ? line("Required by", blocks.map((other, index) => [index ? ", " : "", link(other)])) : null,
    child ? line("Delegated to", child.child, " as ", h("span", { class: "mono" }, child.issue), " ", stateChip(child.state || "queued")) : null,
    issue.untrusted ? h("div", {}, chip(`includes untrusted input from ${issue.untrusted}`, "you")) : null,
  ].filter(Boolean);
  return lines.length ? h("div", { class: "related" }, lines) : null;
}

export function select(value, options, onchange) {
  return h("select", { onchange: (event) => onchange(event.target.value, event.target) },
    options.map(([key, label]) => h("option", { value: key, selected: key === String(value) }, label)));
}

// A slider (0-10 by default) that shows its value while it moves. Pass
// onchange to save: it runs once, SAVE_DELAY_MS after the last move, or at
// once when the slider loses focus. Omit it for a named form field (`name`, `keep`).
const SAVE_DELAY_MS = 600;
export function slider(value, onchange, { min = 0, max = 10, label = "Lowest safety accepted without you", name, keep } = {}) {
  const shown = h("output", { class: "mono" }, String(value));
  let timer = null;
  let pending = null;
  const flush = () => {
    clearTimeout(timer);
    timer = null;
    if (!pending) return;
    const input = pending;
    pending = null;
    onchange(Number(input.value), input);
  };
  return h("div", { class: "row" },
    h("input", { type: "range", name, min: String(min), max: String(max), step: "1", value: String(value), "aria-label": label,
      "data-keep": keep,
      oninput: (event) => { shown.textContent = event.target.value; },
      onchange: onchange ? (event) => { pending = event.target; clearTimeout(timer); timer = setTimeout(flush, SAVE_DELAY_MS); } : undefined,
      onblur: onchange ? flush : undefined }),
    shown);
}

const DOTS = 6;

// Circles read left to right: full (filled), then dotted, then the rest.
const circleGroup = (tone, issue) => (tone === "running" || tone === "yours" || issue.state === "plan_review" ? 0 : tone === "blocked" ? 1 : 2);

// The label with its chord letter underlined, as in the top nav.
function stationLabel(station) {
  const [before, letter, after] = underlineKey(station.label, STATION_KEYS[station.key]);
  return letter ? [h("span", {}, before, h("u", { class: "nav-key" }, letter), after)] : [station.label];
}
const TONE_LABEL = { running: "agent working", yours: "waiting for you", blocked: "waiting for another issue", queued: "waiting for a slot" };

// The line: one station per stage, New to Closed, each a link to the issues
// there. Under the count, a dot per issue says why it is there. New is the
// new-issue button.
export function line(issues, policy, active = "", hold = null) {
  const place = positions(issues);
  return h("div", { class: "line" }, STATIONS.map((station) => {
    if (station.key === "new") return newIssueCell(station);
    const here = issuesAt(station, issues);
    const dotted = here
      .map((issue) => [circleGroup(place.get(issue.id)?.tone, issue), issue])
      .sort((a, b) => a[0] - b[0]).map(([, issue]) => issue);
    const tones = here.map((issue) => legendTone(issue, place.get(issue.id)?.tone));
    // A station whose issues all wait on other issues is idle, and looks it.
    const tone = tones.includes("running") ? "running" : tones.includes("yours") ? "waiting"
      : here.length && tones.every((t) => t === "blocked") ? "blocked" : here.length ? "busy" : "";
    const breakdown = Object.entries(TONE_LABEL).map(([key, label]) => [tones.filter((t) => t === key).length, label]).filter(([n]) => n).map(([n, label]) => `${n} ${label}`);
    const current = station.key === active;
    const body = [
      h("span", { class: "lamp" }, here.length), h("b", {}, ...stationLabel(station)),
      h("span", { class: "dots", "aria-hidden": "true" },
        RECENT_ONLY.includes(station.key) ? null : dotted.slice(0, DOTS).map((issue) => h("i", { class: place.get(issue.id)?.tone ?? "" })),
        !RECENT_ONLY.includes(station.key) && dotted.length > DOTS ? h("span", {}, `+${dotted.length - DOTS}`) : null)];
    const classes = `station ${station.key}${tone ? ` ${tone}` : ""}${current ? " active" : ""}`;
    // The hold sentence is tied to the station key, not the label.
    const held = hold?.text && hold.stations?.includes(station.key) ? hold.text : "";
    return h("a", { class: classes, href: current ? "#/issues" : station.href, "aria-current": current ? "true" : false,
      title: held || breakdown.join(", ") || `Nothing at ${station.label}` }, body);
  }));
}

// The line starts with the new-issue button: a plus on a dark lamp, not a
// count. Nothing waits here; a new issue goes straight to Triage.
function newIssueCell(station) {
  return h("div", { class: "station new" },
    h("button", { type: "button", class: "lamp add", "aria-label": "New issue", ...keyAttrs("new-issue", "New issue"),
      onclick: () => hooks.commands.find((command) => command.id === "new-issue")?.run() }, "+"),
    h("b", {}, station.label),
    h("span", { class: "dots", "aria-hidden": "true" }));
}

// Slot vs blocked: wait_kind wins; without it, the line's tone. Lane and
// capacity waits are not counted as waiting for a slot.
function legendTone(issue, tone) {
  if (issue.wait_kind === "blocked") return "blocked";
  if (issue.wait_kind === "slot") return "queued";
  if (issue.wait_kind === "lane" || issue.wait_kind === "capacity") return "";
  return tone;
}

// Each entry counts the issues drawn in its tone, from the same positions the line uses.
export function legendRow(issues) {
  const place = positions(issues);
  const tones = issues.map((issue) => legendTone(issue, place.get(issue.id)?.tone));
  return h("p", { class: "line-legend muted" },
    Object.entries(TONE_LABEL).map(([key, label]) => h("span", {}, h("i", { class: key }), `${label} (${tones.filter((t) => t === key).length})`)));
}

// The small key hint of a command, or null when the id has no command.
// Compact glyphs (⌘↵) for the chip; title/aria stay on the readable form.
export function keyHint(command) {
  const label = hintFor(hooks.commands, command, isMac, true);
  return label ? h("kbd", { class: "key-hint" }, label) : null;
}

// Attributes that go with a hint: a title that names the keys, and aria-keyshortcuts.
export function keyAttrs(command, label) {
  const keys = hintFor(hooks.commands, command, isMac);
  return keys ? { title: `${label} (${keys})`, "aria-keyshortcuts": ariaKeys(hooks.commands, command) } : {};
}

// A button, with the shortcut of `command` (a registry id) when it has one.
export function commandButton(attrs, label, command) {
  return h("button", { ...keyAttrs(command, label), ...attrs }, label, keyHint(command));
}

// Choose a picture from this computer to replace the gradient; Remove brings the gradient back.
export function imageControl(gate) {
  const file = h("input", { type: "file", accept: "image/*", "aria-label": "Background image" });
  const mode = h("select", { "aria-label": "Fill", onchange: () => saveMode(mode.value) },
    ...Object.entries(MODES).map(([value, { label }]) => h("option", { value }, label)));
  mode.value = savedMode();
  mode.hidden = !savedImage();
  const remove = h("button", { class: "small", type: "button", onclick: () => {
    clearImage();
    remove.hidden = true;
    mode.hidden = true;
    mode.value = savedMode();
    toast("Saved");
  } }, "Remove image");
  remove.hidden = !savedImage();
  file.addEventListener("change", async () => {
    const chosen = file.files[0];
    if (!chosen) return;
    try {
      saveImage(await encodeImage(chosen));
      remove.hidden = false;
      mode.hidden = false;
      toast("Saved");
    } catch (error) {
      fieldError(file, error.message);
    }
    file.value = "";
  });
  return gate("Background image", h("div", { class: "row" }, file, mode, remove), "Replaces the gradient; kept in this browser only");
}

// One row per score that exists, in the style of the recommendation row; the
// score takes the colour of its tag, and the builder's guesses nest under confidence.
function scoreLine(title, value) {
  if (!value) return null;
  const scored = value.score != null && Number.isFinite(Number(value.score));
  const step = Math.min(Math.max(Math.round(Number(value.score)), 1), 10);
  const note = String(value.note ?? "").trim();
  const guesses = value.assumptions?.length
    ? h("ul", {}, value.assumptions.map((line) => h("li", {}, line)))
    : null;
  return h("div", { class: "score-row" },
    h("div", { class: "rec-line" },
      h("span", { class: "rec-label" }, `${title}:`),
      h("span", { class: scored ? `score-value s-${step}` : "score-value" }, scored ? `${value.score}/10` : "not scored")),
    note ? h("p", { class: "score-note" }, note) : null,
    guesses);
}

// Bold summary (the reviewer's one-line reason), then `recommended`, the two scores, `why`, and the rest under
// "Patch details". The merge card and the Patch panel both use this, so the
// order lives in one place; each passes only the parts it has.
export function reviewBlock(issue, { recommended = null, why = null } = {}) {
  const review = issue.review ?? {};
  const parts = [
    review.reason ? h("p", { class: "verdict-reason" }, review.reason) : null,
    recommended,
    scoreLine("Confidence", issue.confidence),
    scoreLine("Quality", issue.quality),
    why,
    review.summary || review.notes ? h("div", { class: "details" }, h("h3", {}, "Patch details"), review.summary ? prose(review.summary) : null, review.notes ? prose(review.notes) : null) : null,
  ].filter(Boolean);
  return parts.length ? parts : null;
}

export function scoreChips(issue) {
  return [confidenceChip(issue.confidence, ui.status?.policy), qualityChip(issue.quality, ui.status?.policy), scoreGapChip(issue.confidence, issue.quality)];
}
