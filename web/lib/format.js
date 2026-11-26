// How things are shown: times, state chips, a small safe Markdown, and diffs.

import { diagram, isMermaidFence } from "./diagram.js";
import { emptyState, h } from "./dom.js";
import { highlight } from "./highlight.js";

export { ago, clock, live, span, took, until } from "./time.js";

// Every stored state: its name, its tone, and the station of the line it is
// at. The one place a state id becomes words; nothing else hard-codes a
// stage name. Done and the closed states are at no working station.
export const STATE = {
  queued: ["Queued", "", "triage"],
  triaging: ["Triaging", "run", "triage"],
  needs_info: ["Needs your answer", "you", "triage"],
  plan_review: ["Approve scope", "plan", "plan"],
  ready: ["Ready to build", "", "build"],
  building: ["Building", "run", "build"],
  delegated: ["Delegated", "run", "build"],
  built: ["Waiting for agent review", "", "review"],
  reviewing: ["Agent review", "run", "review"],
  reviewed: ["Waiting for the check", "", "check"],
  merging: ["Checking", "run", "check"],
  review: ["Review changes", "you", "review"],
  approved: ["Approved", "", "land"],
  landing: ["Landing", "run", "land"],
  done: ["Done", "ok", "done"],
  reverted: ["Reverted", "", "closed"],
  rejected: ["Rejected", "", "closed"],
  split: ["Split", "", "closed"],
  attention: ["Needs attention", "bad", ""],
};

// The stages of the line, in order: key and name. New is where an issue
// comes in; Ship is factory-level (what landed and waits for the next ship).
export const STAGE_NAMES = [["new", "New"], ["triage", "Triage"], ["plan", "Plan"], ["build", "Build"], ["check", "Check"], ["review", "Review"], ["land", "Land"], ["ship", "Ship"]];
// Where an issue ends: off the line.
export const END_NAMES = [["done", "Done"], ["closed", "Closed"]];

// The states at a station, from STATE.
export const statesAt = (station) => Object.keys(STATE).filter((state) => STATE[state][2] === station);

// A run's stored label (a key) as a one-word tag, named like its stage, with
// its explanation. Labels stored before the keys existed show the same words.
const REBASE = ["rebase", "The patch no longer applies to the newest code; an agent is updating it."];
const CHECK = ["check", "Replaying the patch on the newest code and running the check."];
export const RUN_LABELS = {
  rebase: REBASE, "check-only": CHECK,
  "rebase (off the lane)": REBASE, Rebasing: REBASE,
  "merge (check only)": CHECK, Checking: CHECK,
};

// { text, title } for a run's label, or null when it has none. The old label
// "merge" belonged to review_merge and land_merge runs: the def names the stage.
export function runTag(label, def) {
  if (!label) return null;
  if (label === "merge") return { text: phaseOf(def), title: "" };
  const [text, title] = RUN_LABELS[label] ?? [String(label), ""];
  return { text, title };
}

export const RUN_TONE = { running: "run", succeeded: "ok", failed: "bad", interrupted: "bad", cancelled: "" };
export const SEVERITY_TONE = { critical: "bad", high: "bad", medium: "you", low: "", info: "" };

export function chip(text, tone = "", live = false) {
  return h("span", { class: `chip ${tone}` }, live ? h("span", { class: "dot" }) : null, text);
}

export const NO_FALLBACK = "No fallback provider configured.";

// True when Claude cannot take work and Cursor is no way out (not usable or unread).
export function noFallback(last) {
  return /^Claude/.test(last?.why ?? "") && !last?.readings?.cursor?.ok;
}

export function stateChip(state) {
  const [label, tone] = STATE[state] ?? [state, ""];
  return chip(label, tone, tone === "run");
}

// The mark of a landed issue a ship carried to your checkout: { commit, at }.
export function shippedChip(shipped) {
  if (!shipped?.commit) return null;
  return h("span", { class: "chip ok", title: `Shipped in ${String(shipped.commit).slice(0, 7)} on ${new Date(shipped.at).toLocaleString()}` }, "Shipped");
}

export function runChip(status) {
  return chip(status, RUN_TONE[status] ?? "", status === "running");
}

// A deliberately small Markdown subset: headings, bullets, fenced code,
// inline code and bold, and issue ids (I-0042 or #I-0042) as links. Built
// from text nodes, so input cannot inject markup. A ```mermaid block is a
// diagram (lib/diagram.js).
// An image attached to an issue, as the issue's text refers to it.
const IMAGE = /^!\[([^\]]*)\]\((?:\/api\/)?attachments\/([0-9a-f]{16}\.(?:png|jpg|gif|webp))\)$/;

export function inline(text) {
  const parts = [];
  for (const piece of text.split(/(`[^`]+`|\*\*[^*]+\*\*|!\[[^\]]*\]\((?:\/api\/)?attachments\/[0-9a-f]{16}\.\w+\)|#?\bI-\d{4,}\b)/)) {
    const image = IMAGE.exec(piece);
    if (image) {
      const src = `/api/attachments/${image[2]}`;
      parts.push(h("a", { class: "attached", href: src, target: "_blank", rel: "noopener" }, h("img", { src, alt: image[1] || "attached image", loading: "lazy" })));
    } else if (/^#?I-\d{4,}$/.test(piece)) parts.push(h("a", { href: `#/issue/${piece.replace("#", "")}` }, piece));
    else if (piece.startsWith("`") && piece.length > 2) parts.push(h("code", {}, piece.slice(1, -1)));
    else if (piece.startsWith("**") && piece.length > 4) parts.push(h("strong", {}, piece.slice(2, -2)));
    else if (piece) parts.push(piece);
  }
  return parts;
}

export function prose(text) {
  const root = h("div", { class: "prose" });
  const lines = String(text ?? "").split("\n");
  let list = null;
  let paragraph = [];
  const flush = () => {
    if (paragraph.length) root.append(h("p", {}, inline(paragraph.join(" "))));
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim().startsWith("```")) {
      flush();
      list = null;
      const code = [];
      for (index += 1; index < lines.length && !lines[index].trim().startsWith("```"); index += 1) code.push(lines[index]);
      root.append(isMermaidFence(line) ? diagram(code.join("\n")) : h("pre", {}, code.join("\n")));
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      list = null;
      root.append(h(heading[1].length <= 2 ? "h3" : "h4", {}, inline(heading[2])));
    } else if (bullet) {
      flush();
      if (!list) root.append((list = h("ul")));
      list.append(h("li", {}, inline(bullet[1])));
    } else if (!line.trim()) {
      flush();
      list = null;
    } else {
      list = null;
      paragraph.push(line.trim());
    }
  }
  flush();
  return root;
}

// Full files a human opened from a diff, by issue and path, so they stay
// open when the page redraws.
const fullFiles = new Map();
// Key-change diffs a human expanded past their excerpt, by issue and path.
const wholeDiffs = new Set();
// The most rows a key change shows before "Show whole diff".
export const EXCERPT_ROWS = 20;

// The rows of the hunk with the most added or deleted lines, from its `@@`
// header, cut to EXCERPT_ROWS. A diff that fits is returned whole.
function excerptRows(file) {
  if (file.rows.length <= EXCERPT_ROWS) return file.rows;
  let best = file.hunks[0];
  for (const hunk of file.hunks) if (hunk.changes > best.changes) best = hunk;
  return best.rows.slice(0, EXCERPT_ROWS);
}

function fullFileView(file, added, path) {
  if (file.error) return h("p", { class: "muted", style: "margin:8px 12px" }, file.error);
  if (file.missing) return h("p", { class: "muted", style: "margin:8px 12px" }, "The patch deletes this file.");
  if (file.binary || file.too_large) return h("p", { class: "muted", style: "margin:8px 12px" }, `${file.binary ? "A binary file" : "Too large to show"} (${file.size} bytes).`);
  const lines = file.text.replace(/\n$/, "").split("\n");
  return lines.map((line, index) => h("div", { class: `${added.has(index + 1) ? "add " : ""}full` },
    h("span", { class: "ln" }, String(index + 1)), highlight(line, path)));
}

const MEDIA = {
  img: /\.(png|jpe?g|gif|webp|svg)$/i,
  audio: /\.(mp3|wav|ogg)$/i,
  video: /\.(mp4|webm)$/i,
};

// The sides of a changed image, audio or video file as real media. A side the
// patch does not have (an added or deleted file) is left out.
function mediaView(file, tag, rawUrl) {
  const side = (name, label) => {
    const holder = h("figure", { class: "media-side" }, h("figcaption", {}, label));
    const media = h(tag, { src: rawUrl(file.path, name), controls: tag === "img" ? null : true, alt: `${label}: ${file.path}`,
      onerror: () => media.replaceWith(h("p", { class: "muted" }, "Could not load this file.")) });
    holder.append(media);
    return holder;
  };
  return h("div", { class: "media-pair" }, file.added_file ? null : side("before", "Before"), file.deleted ? null : side("after", "After"));
}

// A patch as files you can open, each showing its hunks or, on request, the
// whole file after the change with the changed lines marked. `load(path)`
// fetches the whole file; without it there is no full view. With `rawUrl(path,
// side)`, image, audio and video files show as media instead of hunks. With
// `highlights` ([{ path, note }] from the reviewing agent), the files it names
// come first under "Key changes", each with its note, and the rest follow
// under "Other changes".
export function diffView(text, { key = "", load = null, rawUrl = null, highlights = [] } = {}) {
  const root = h("div");
  const lines = text.split("\n");
  if (lines.length > 6000) root.append(h("p", { class: "muted" }, `Showing the first 6000 of ${lines.length} lines.`));
  let current = null;
  let line = 0;
  const files = [];
  for (const raw of lines.slice(0, 6000)) {
    if (raw.startsWith("diff --git")) {
      current = { path: / b\/(.*)$/.exec(raw)?.[1] ?? raw, rows: [], hunks: [], added: new Set(), deleted: false, added_file: false };
      files.push(current);
      continue;
    }
    if (!current) continue;
    // `git format-patch` ends the mail with "-- " and a version line.
    if (raw === "-- ") break;
    if (raw.startsWith("deleted file")) current.deleted = true;
    if (raw.startsWith("new file")) current.added_file = true;
    if (/^(index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(raw)) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
    if (hunk) line = Number(hunk[1]);
    else if (raw.startsWith("+")) current.added.add(line++);
    else if (!raw.startsWith("-") && !raw.startsWith("\\")) line += 1;
    const kind = hunk ? "hunk" : raw.startsWith("+") ? "add" : raw.startsWith("-") ? "del" : "";
    const marked = !hunk && /^[-+ ]/.test(raw);
    const row = h("div", { class: kind }, marked ? raw[0] : null, hunk ? raw || " " : highlight(marked ? raw.slice(1) : raw, current.path));
    current.rows.push(row);
    if (hunk) current.hunks.push({ rows: [], changes: 0 });
    const last = current.hunks.at(-1);
    if (last) {
      last.rows.push(row);
      if (kind === "add" || kind === "del") last.changes += 1;
    }
  }
  const notes = new Map();
  for (const item of Array.isArray(highlights) ? highlights : []) {
    if (typeof item?.path === "string" && !notes.has(item.path)) notes.set(item.path, String(item.note ?? ""));
  }
  const keyFiles = [...notes.keys()].map((path) => files.find((file) => file.path === path)).filter(Boolean);
  if (keyFiles.length === 0) root.append(...files.map((file) => fileView(file, "", key, load, rawUrl)));
  else {
    const rest = files.filter((file) => !keyFiles.includes(file));
    root.append(h("section", { class: "diff-group" }, h("h3", {}, "Key changes"), keyFiles.map((file) => fileView(file, notes.get(file.path), key, load, rawUrl, true))));
    if (rest.length) root.append(h("section", { class: "diff-group" }, h("h3", {}, "Other changes"), rest.map((file) => fileView(file, "", key, load, rawUrl))));
  }
  if (files.length === 0) root.append(emptyState("The diff is empty."));
  return root;
}

// One file of a diff, with the reviewer's note above its body when it has one.
// With `excerpt`, a long diff shows only its main hunk until expanded.
function fileView(file, note, key, load, rawUrl, excerpt = false) {
  const noteLine = note ? h("p", { class: "diff-note" }, note) : null;
  const tag = rawUrl && Object.keys(MEDIA).find((name) => MEDIA[name].test(file.path));
  if (tag) {
    return h("details", { class: "diff-file", open: true },
      h("summary", {}, h("span", {}, file.path)), noteLine, h("div", { class: "diff-body" }, mediaView(file, tag, rawUrl)));
  }
  const id = `${key}:${file.path}`;
  const body = h("div", { class: "diff-body" });
  const show = () => {
    const full = fullFiles.get(id);
    const cut = excerpt && file.hunks.length > 0 && file.rows.length > EXCERPT_ROWS && !wholeDiffs.has(id);
    const rows = cut ? excerptRows(file) : file.rows;
    const more = cut ? h("p", { class: "muted", style: "margin:8px 12px" }, `Showing ${rows.length} of ${file.rows.length} diff lines `,
      h("button", { class: "small", type: "button", onclick: (event) => {
        event.preventDefault();
        wholeDiffs.add(id);
        show();
      } }, "Show whole diff")) : null;
    body.replaceChildren(...(full?.open ? (full.file ? fullFileView(full.file, file.added, file.path) : [h("p", { class: "muted", style: "margin:8px 12px" }, "Loading…")]) : more ? [...rows, more] : rows));
    toggle.textContent = full?.open ? "Changes only" : "Full file";
  };
  const toggle = h("button", { class: "small", type: "button", onclick: (event) => {
    event.preventDefault();
    const full = fullFiles.get(id) ?? { open: false, file: null };
    full.open = !full.open;
    if (!full.open) wholeDiffs.delete(id);
    fullFiles.set(id, full);
    if (full.open && !full.file) {
      load(file.path).then((loaded) => { full.file = loaded; }, (error) => { full.file = { error: error.message }; }).then(show);
    }
    show();
  } });
  const view = h("details", { class: "diff-file", open: true },
    h("summary", {}, h("span", {}, file.path), load && !file.deleted ? toggle : null), noteLine, body);
  show();
  return view;
}

// Risk 1-10 on one scale shared with priority: the plain chip at 1, stronger
// text and border through 5, the status red at 10. The class scale-N picks
// the step; styles.css defines the colours.
function riskScaleChip(risk, text) {
  const level = Math.min(Math.max(Math.round(Number(risk)) || 10, 1), 10);
  return h("span", { class: `chip risk scale-${level}` }, text);
}

export function riskChip(risk) {
  if (!risk) return null;
  return riskScaleChip(risk, `Risk: ${risk}`);
}

// The requester's hint, same scale as Risk: N, labelled so it is not the
// factory's rating.
export function suggestedRiskChip(risk) {
  if (!risk) return null;
  return riskScaleChip(risk, `Suggested risk ${risk}`);
}

// Confidence and quality as a traffic light tied to the policy, so the colour
// says what the factory does: green merges on its own, yellow waits for a
// human, red is far enough below that it goes back (quality) or is doubtful.
// The score sits in the text; the note shows on hover. No score, no colour.
function scoreChip(label, value, tone) {
  const score = value?.score == null ? NaN : Number(value.score);
  if (!value || !Number.isFinite(score)) return value ? h("span", { class: "chip", title: "Not scored: the answer had no score from 1 to 10" }, `${label} not scored`) : null;
  return h("span", { class: `chip ${tone(score)}`, title: value.note || undefined }, `${label} ${score}`);
}

export function confidenceChip(confidence, policy = {}) {
  const min = Number(policy.min_confidence);
  return scoreChip("Confidence", confidence, (score) => (score >= min ? "green" : score < min - 2 ? "bad" : "yellow"));
}

export function qualityChip(quality, policy = {}) {
  const min = Number(policy.min_quality);
  const rebuild = Number(policy.rebuild_below_quality);
  return scoreChip("Quality", quality, (score) => (score >= min ? "green" : score < rebuild ? "bad" : "yellow"));
}

// Builder sure, reviewer unimpressed: confidence minus quality is 4 or more.
export const SCORE_GAP = 4;
export function scoreGapChip(confidence, quality) {
  const c = confidence?.score;
  const q = quality?.score;
  if (!Number.isInteger(c) || !Number.isInteger(q) || c - q < SCORE_GAP) return null;
  return h("span", { class: "chip yellow", title: `Confidence ${c} is ${c - q} above quality ${q}: builder sure, reviewer unimpressed` }, `Gap ${c - q}`);
}

// Priorities, first taken first; the server's order (server/core/priority.mjs).
export const PRIORITIES = ["very high", "high", "medium", "low", "lowest"];
// A missing or unknown priority is medium.
export function priorityRank(issue) {
  const rank = PRIORITIES.indexOf(issue.priority);
  return rank === -1 ? PRIORITIES.indexOf("medium") : rank;
}

// A badge on the risk scale: lowest is step 1 (plain chip), medium 5
// (stronger text and border), very high 10 (red); low and high sit between.
// A missing or unknown priority is medium.
const PRIORITY_STEP = { "very high": 10, high: 8, medium: 5, low: 3, lowest: 1 };
export function priorityChip(priority) {
  const key = priority in PRIORITY_STEP ? priority : "medium";
  return riskScaleChip(PRIORITY_STEP[key], `${key[0].toUpperCase()}${key.slice(1)} priority`);
}

// The id of the first issue waiting for the human other than `currentId`, or null.
export function nextNeedsYou(needsYou, currentId) {
  return (needsYou ?? []).find((item) => item.id !== currentId)?.id ?? null;
}

// The ids either side of `currentId` in the needs-you list; null at the ends, no wrap.
export function neighbourNeedsYou(needsYou, currentId) {
  const ids = (needsYou ?? []).map((item) => item.id);
  const at = ids.indexOf(currentId);
  return { prev: at > 0 ? ids[at - 1] : null, next: ids[at + 1] ?? null };
}

// The pipeline phase a running def belongs to; other defs keep their own name.
const PHASES = { triage: "triage", plan: "plan", build: "build", review_patch: "review", check_patch: "check", review_merge: "check", land_merge: "land" };
export const phaseOf = (def) => PHASES[def] ?? def ?? "running";
