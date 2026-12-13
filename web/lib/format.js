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
  triaging: ["Triaging", "phase phase-triage", "triage"],
  needs_info: ["Needs your answer", "phase phase-triage ask", "triage"],
  plan_review: ["Needs your approval", "phase phase-plan ask", "plan"],
  ready: ["Ready to build", "", "build"],
  building: ["Building", "phase phase-build", "build"],
  delegated: ["Delegated", "run delegated", "build"],
  built: ["Waiting for agent review", "", "review"],
  reviewing: ["Agent review", "phase phase-review", "review"],
  reviewed: ["Waiting for agent review", "", "review"], // stored by older factories; migration 0006 moves it to built
  review: ["Needs your review", "phase phase-review ask", "review"],
  approved: ["Changes approved", "", "integrate"],
  merging: ["Integrating", "phase phase-integrate", "integrate"],
  landing: ["Integrating", "phase phase-integrate", "integrate"],
  done: ["Done", "phase phase-done", "done"],
  reverted: ["Undone", "", "closed"], // stored state id
  rejected: ["Rejected", "", "closed"],
  split: ["Split", "", "closed"],
  attention: ["Needs attention", "bad attention", ""],
};

// The states with a run in flight: their chip shows the live dot.
export const LIVE_STATES = ["triaging", "building", "delegated", "reviewing", "merging", "landing"];

// The stages of the line, in order: key and name. New is where an issue
// comes in; Done and Closed are where it ends. Approving a plan happens in
// Plan and approving a patch in Review. Shipping is the Ready to ship
// panel, not a station.
export const STAGE_NAMES = [["new", "New"], ["triage", "Triage"], ["plan", "Plan"], ["build", "Build"], ["review", "Review"], ["integrate", "Integrate"], ["done", "Done"], ["closed", "Closed"]];

// The states at a station, from STATE.
export const statesAt = (station) => Object.keys(STATE).filter((state) => STATE[state][2] === station);

// A run's tag: the stage its def belongs to, one lowercase word, with the
// stored label's explanation on hover. A batch of Integrate is labelled
// "integrate (batch of N)"; labels stored by older factories name the same
// stage, so the def decides the word.
export function runTag(label, def) {
  if (!label) return null;
  const batch = /^integrate \(batch of (\d+)\)$/.exec(String(label));
  const title = batch ? `A batch of ${batch[1]} approved patches, replayed onto the newest code, tested once and landed together.` : "";
  return { text: phaseOf(def), title };
}

export const RUN_TONE = { running: "run", succeeded: "ok", failed: "bad", interrupted: "bad", cancelled: "" };

// Every tag starts with a capital letter (docs/visual-guide.md).
const capital = (text) => (typeof text === "string" && text ? text[0].toUpperCase() + text.slice(1) : text);

export function chip(text, tone = "", live = false) {
  return h("span", { class: `chip ${tone}` }, live ? h("span", { class: "dot" }) : null, capital(text));
}

// What Build recorded for the patch's tests. A workflow edit does not run
// them: Integrate checks the workflows when it lands them (compile, contract,
// flow tests, load) and undoes a landing that breaks them. not_run is a skip
// (neutral), never the green passed chip; Integrate still runs the full check.
export function checkChip(issue, check) {
  if (issue.type === "flows") {
    const tag = chip("Workflows checked when it lands");
    tag.title = "Your check command does not run on workflow edits. When this lands, the factory checks that the workflows compile, keep every stage it calls, pass their own tests and load. If any of that fails, the landing is undone.";
    return tag;
  }
  if (check === "passed") return chip("Check passed", "run-status ok");
  if (check === "failed") return chip("Check failed", "bad");
  if (check === "not_run") {
    const tag = chip("Tests run in Integrate");
    const reason = String(issue.patch?.check_reason ?? "").trim();
    if (reason) tag.title = reason;
    return tag;
  }
  return chip(check ? `Check: ${check}` : "Check not run");
}

// The phases that have a colour of their own, as the tag text and the
// station key: Triage pink, Plan violet, Build blue, Review yellow,
// Integrate orange, Done green (docs/visual-guide.md).
export const PHASE_TAGS = ["triage", "plan", "build", "review", "integrate", "done"];

// A phase tag: the lowercase phase word in its phase colour. Any other word
// (sync, running) is a plain grey tag.
export function phaseChip(text, live = false) {
  return chip(text, PHASE_TAGS.includes(text) ? `phase phase-${text}` : "", live);
}

// Who did it, as people read it: the hung-run doctor is Dr. Watson.
export const byName = (by) => (by === "doctor" ? "Dr. Watson" : by);

export const NO_FALLBACK = "No fallback provider configured.";

// True when Claude cannot take work and Cursor is no way out (not logged in or unread).
export function noFallback(last) {
  return /^Claude/.test(last?.why ?? "") && !last?.readings?.cursor?.logged_in;
}

// A verdict (the agent's, or what it recommends) as plain coloured words:
// approve green, reject red, anything else yellow.
export function verdictText(verdict, words = verdict) {
  const kind = verdict === "approve" ? "approve" : verdict === "reject" ? "reject" : "other";
  return h("span", { class: `verdict-text verdict-${kind}` }, String(words).replace(/_/g, " "));
}

// The reviewer verdict in the patch header as a tag: approve green, reject
// red, anything else yellow, grey before a review.
export function reviewChip(review) {
  if (!review) return chip("Agent: Not reviewed yet");
  const status = review.status;
  const word = String(status).replace(/_/g, " ");
  return chip(`Agent: ${word.charAt(0).toUpperCase()}${word.slice(1)}`, status === "approve" ? "run-status ok" : status === "reject" ? "bad" : "yellow");
}

export function stateChip(state) {
  const [label, tone] = STATE[state] ?? [state, ""];
  return chip(label, tone, LIVE_STATES.includes(state));
}

// The mark of a landed issue a ship carried to your checkout: { commit, at }.
export function shippedChip(shipped) {
  if (!shipped?.commit) return null;
  return h("span", { class: "chip ok shipped", title: `Shipped in ${String(shipped.commit).slice(0, 7)} on ${new Date(shipped.at).toLocaleString()}` }, "Shipped");
}

export function runChip(status) {
  return chip(status, `run-status ${RUN_TONE[status] ?? ""}`, status === "running");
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

// One 1-10 attention scale shared by safety and priority: the plain chip at
// 1, stronger text and border through 5, the status red at 10. The class
// scale-N picks the step; styles.css defines the colours.
function scaleChip(level, text) {
  const step = Math.min(Math.max(Math.round(Number(level)) || 10, 1), 10);
  return h("span", { class: `chip scaled scale-${step}` }, text);
}

// Safety 10 is the plain chip and safety 1 the red one: the attention step
// is 11 - safety. An unreadable safety counts as 1, as on the server.
export function safetyChip(safety) {
  if (!safety) return null;
  return scaleChip(11 - (Math.round(Number(safety)) || 1), `Safety: ${safety}`);
}

// The requester's hint, same scale as Safety: N, labelled so it is not the
// factory's rating.
export function suggestedSafetyChip(safety) {
  if (!safety) return null;
  return scaleChip(11 - (Math.round(Number(safety)) || 1), `Suggested safety ${safety}`);
}

// Confidence and quality as a traffic light tied to the policy, so the colour
// says what the factory does: green merges on its own, yellow waits for a
// human, red is far enough below that it goes back (quality) or is doubtful.
// The score sits in the text; the note shows on hover. No score, no colour.
function scoreChip(label, value, tone) {
  const score = value?.score == null ? NaN : Number(value.score);
  if (!value || !Number.isFinite(score)) return value ? h("span", { class: "chip", title: "Not scored: the answer had no score from 1 to 10" }, `${label} not scored`) : null;
  const step = Math.min(Math.max(Math.round(score), 1), 10);
  return h("span", { class: `chip score s-${step}`, title: value.note || undefined }, `${label} ${score}`);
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

// A badge on the attention scale: lowest is step 1 (plain chip), medium 5
// (stronger text and border), very high 10 (red); low and high sit between.
// A missing or unknown priority is medium.
const PRIORITY_STEP = { "very high": 10, high: 8, medium: 5, low: 3, lowest: 1 };
export function priorityChip(priority) {
  const key = priority in PRIORITY_STEP ? priority : "medium";
  return scaleChip(PRIORITY_STEP[key], `${key[0].toUpperCase()}${key.slice(1)} priority`);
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
  triage: "triage", plan: "plan", build: "build", rewire: "build", review: "review", integrate: "integrate",
  validate_landed: "integrate", land_merge: "sync", resolve_sync: "sync",
  edit_flows: "build", review_patch: "review", check_patch: "integrate", review_merge: "integrate", // stored def name
};
export const phaseOf = (def) => PHASES[def] ?? def ?? "running";
// The same, as a stage word for people: Build, Review. Other defs keep their name.
export const stageWord = (def) => (PHASES[def] ? PHASES[def][0].toUpperCase() + PHASES[def].slice(1) : def ?? "Running");
