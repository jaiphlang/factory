// How things are shown: times, state chips, a small safe Markdown, and diffs.

import { diagram, isMermaidFence } from "./diagram.js";
import { h } from "./dom.js";

export { ago, clock, formatMinutes, live, span, took, until } from "./time.js";
export { EXCERPT_ROWS, diffView } from "./diff-view.js";

// Every stored state: its name, its tone, and the station of the line it is
// at. The one place a state id becomes words; nothing else hard-codes a
// stage name. attention has no station of its own; the line places it at
// the station it failed from.
export const STATE = {
  queued: ["Queued", "", "triage"],
  triaging: ["Triaging", "run", "triage"],
  needs_info: ["Needs your answer", "you", "triage"],
  plan_review: ["Plan to approve", "plan", "plan"],
  ready: ["Ready to build", "", "build"],
  building: ["Building", "run", "build"],
  delegated: ["Delegated", "run", "build"],
  built: ["Waiting for agent review", "", "review"],
  reviewing: ["Agent review", "run", "review"],
  reviewed: ["Waiting for the check", "", "check"],
  merging: ["Integrating", "run", "check"],
  review: ["Changes to review", "you", "review"],
  approved: ["Approved, waiting for Integrate", "", "land"],
  landing: ["Landing", "run", "land"],
  done: ["Done", "ok", "done"],
  reverted: ["Undone", "", "closed"], // stored state id
  rejected: ["Rejected", "", "closed"],
  split: ["Split", "", "closed"],
  attention: ["Needs attention", "bad", ""],
};

// The stages of the line, in order: key and name. New is where an issue
// comes in; Done and Closed are where it ends. Shipping is the Ready to
// ship panel, not a station.
export const STAGE_NAMES = [["new", "New"], ["triage", "Triage"], ["plan", "Plan"], ["build", "Build"], ["check", "Check"], ["review", "Review"], ["land", "Land"], ["done", "Done"], ["closed", "Closed"]];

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
// "merge" belonged to review_merge and land_merge runs (stored def name): the def names the stage.
export function runTag(label, def) {
  if (!label) return null;
  if (label === "merge") return { text: phaseOf(def), title: "" };
  const [text, title] = RUN_LABELS[label] ?? [String(label), ""];
  return { text, title };
}

export const RUN_TONE = { running: "run", succeeded: "ok", failed: "bad", interrupted: "bad", cancelled: "" };

export function chip(text, tone = "", live = false) {
  return h("span", { class: `chip ${tone}` }, live ? h("span", { class: "dot" }) : null, text);
}

export const NO_FALLBACK = "No fallback provider configured.";

// True when Claude cannot take work and Cursor is no way out (not logged in or unread).
export function noFallback(last) {
  return /^Claude/.test(last?.why ?? "") && !last?.readings?.cursor?.logged_in;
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
const PHASES = {
  triage: "triage", plan: "plan", build: "build", review: "review", integrate: "check", land_merge: "land",
  review_patch: "review", check_patch: "check", review_merge: "check", // stored def name
};
export const phaseOf = (def) => PHASES[def] ?? def ?? "running";
// The same, as a stage word for people: Build, Review. Other defs keep their name.
export const stageWord = (def) => (PHASES[def] ? PHASES[def][0].toUpperCase() + PHASES[def].slice(1) : def ?? "Running");
