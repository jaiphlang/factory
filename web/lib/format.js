// How things are shown: times, state chips, a small safe Markdown, and diffs.

import { h } from "./dom.js";

export function ago(iso) {
  if (!iso) return "";
  const seconds = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 0) return until(iso);
  if (seconds < 45) return "just now";
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

export function until(iso) {
  const seconds = Math.round((Date.parse(iso) - Date.now()) / 1000);
  if (seconds < 60) return "in under a minute";
  if (seconds < 3600) return `in ${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `in ${Math.round(seconds / 3600)}h`;
  return `in ${Math.round(seconds / 86400)}d`;
}

export function clock(iso) {
  return iso ? new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
}

// Run-level times come from journal timestamps, which have one-second
// resolution, so a zero difference means "under a second", not "instant".
export function span(startIso, endIso) {
  const ms = Date.parse(endIso) - Date.parse(startIso);
  return ms < 1000 ? "under 1s" : took(ms);
}

export function took(ms) {
  if (ms === null || ms === undefined) return "";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}

export const STATE = {
  proposed: ["Proposed", "you"],
  queued: ["Queued", ""],
  triaging: ["Triaging", "run"],
  needs_info: ["Needs your answer", "you"],
  plan_review: ["Plan review", "you"],
  ready: ["Ready to build", ""],
  building: ["Building", "run"],
  built: ["Waiting to merge", ""],
  merging: ["Review & merge", "run"],
  review: ["Your review", "you"],
  approved: ["Approved", ""],
  landing: ["Landing", "run"],
  done: ["Done", "ok"],
  reverted: ["Reverted", ""],
  rejected: ["Rejected", ""],
  split: ["Split", ""],
  attention: ["Needs attention", "bad"],
};
export const RUN_TONE = { running: "run", succeeded: "ok", failed: "bad", interrupted: "bad", cancelled: "" };
export const SEVERITY_TONE = { critical: "bad", high: "bad", medium: "you", low: "", info: "" };

export function chip(text, tone = "", live = false) {
  return h("span", { class: `chip ${tone}` }, live ? h("span", { class: "dot" }) : null, text);
}

export function stateChip(state) {
  const [label, tone] = STATE[state] ?? [state, ""];
  return chip(label, tone, tone === "run");
}

export function runChip(status) {
  return chip(status, RUN_TONE[status] ?? "", status === "running");
}

// A deliberately small Markdown subset: headings, bullets, fenced code,
// inline code and bold. Built from text nodes, so input cannot inject markup.
// An image attached to an issue, as the issue's text refers to it.
const IMAGE = /^!\[([^\]]*)\]\((?:\/api\/)?attachments\/([0-9a-f]{16}\.(?:png|jpg|gif|webp))\)$/;

export function inline(text) {
  const parts = [];
  for (const piece of text.split(/(`[^`]+`|\*\*[^*]+\*\*|!\[[^\]]*\]\((?:\/api\/)?attachments\/[0-9a-f]{16}\.\w+\))/)) {
    const image = IMAGE.exec(piece);
    if (image) {
      const src = `/api/attachments/${image[2]}`;
      parts.push(h("a", { class: "attached", href: src, target: "_blank", rel: "noopener" }, h("img", { src, alt: image[1] || "attached image", loading: "lazy" })));
    } else if (piece.startsWith("`") && piece.length > 2) parts.push(h("code", {}, piece.slice(1, -1)));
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
      root.append(h("pre", {}, code.join("\n")));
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

export function diffView(text) {
  const root = h("div");
  const lines = text.split("\n");
  if (lines.length > 6000) root.append(h("p", { class: "muted" }, `Showing the first 6000 of ${lines.length} lines.`));
  let body = null;
  for (const line of lines.slice(0, 6000)) {
    if (line.startsWith("diff --git")) {
      const name = / b\/(.*)$/.exec(line)?.[1] ?? line;
      body = h("div", { class: "diff-body" });
      root.append(h("details", { class: "diff-file", open: true }, h("summary", {}, name), body));
      continue;
    }
    if (!body) continue;
    // `git format-patch` ends the mail with "-- " and a version line.
    if (line === "-- ") break;
    if (/^(index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(line)) continue;
    const kind = line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
    body.append(h("div", { class: kind }, line || " "));
  }
  if (!root.querySelector(".diff-file")) root.append(h("div", { class: "empty" }, "The diff is empty."));
  return root;
}

export function riskChip(risk) {
  return risk ? chip(`${risk} risk`, risk === "high" ? "bad" : risk === "medium" ? "you" : "") : null;
}
