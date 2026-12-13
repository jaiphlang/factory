// Three-way merge for a workflow-upgrade issue: base is the previous shipped
// bytes, ours is the project's copy, theirs is the new shipped file. Recovers
// the base from the copy when it still matches shipped.json, else from the
// install left aside beside home, else from the previous release tag. Never
// invents a merge when the base is missing. See docs/updating.md.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

// server/factory/stages.mjs clips the rewire instruction at 20,000 characters
// and appends "… (truncated)" past that. An upgrade issue's body is that
// instruction, so every filed body stays within this limit.
export const REWIRE_LIMIT = 20000;
const DIFF_MAX_BUFFER = 32 * 1024 * 1024;

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// Same path shape as workspace/npm-install asidePath; migrations may not
// import workspace, so the formula lives here too.
export function previousInstallRoot(home) {
  if (!home) return "";
  return join(dirname(home), `.${basename(home)}-previous`);
}

function numbers(version) {
  return String(version ?? "").split(".").map(Number);
}

function newer(a, b) {
  const [x, y] = [numbers(a), numbers(b)];
  for (let i = 0; i < 3; i += 1) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

export function previousReleaseTag(tags, version) {
  let best = null;
  for (const tag of tags) {
    const match = /^v(\d+\.\d+\.\d+)$/.exec(tag);
    if (!match || !newer(version, match[1])) continue;
    if (!best || newer(match[1], best.slice(1))) best = tag;
  }
  return best;
}

function readIfHash(path, expected) {
  if (!path || !existsSync(path)) return null;
  try {
    const bytes = readFileSync(path);
    return sha256(bytes) === expected ? bytes : null;
  } catch {
    return null;
  }
}

function tagsAt(home) {
  const result = spawnSync("git", ["tag", "--list", "v*"], {
    cwd: home,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  if (result.status !== 0 || !result.stdout) return [];
  return result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
}

function showAtTag(home, tag, key, expected) {
  const result = spawnSync("git", ["show", `${tag}:${key}`], {
    cwd: home,
    encoding: "buffer",
    maxBuffer: DIFF_MAX_BUFFER,
  });
  if (result.status !== 0 || result.stdout == null) return null;
  const bytes = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout);
  return sha256(bytes) === expected ? bytes : null;
}

// Bytes of the previous shipped file that match `expected` hash, or null.
export function recoverBaseBytes(key, expected, ctx) {
  if (!expected || !key) return null;
  const aside = previousInstallRoot(ctx?.home);
  const fromAside = readIfHash(aside ? join(aside, key) : "", expected);
  if (fromAside) return fromAside;
  if (!ctx?.home || !ctx?.factoryVersion) return null;
  const tag = previousReleaseTag(tagsAt(ctx.home), ctx.factoryVersion);
  if (!tag) return null;
  return showAtTag(ctx.home, tag, key, expected);
}

function asBuffer(value) {
  if (value == null) return Buffer.alloc(0);
  return Buffer.isBuffer(value) ? value : Buffer.from(String(value));
}

function writeTemp(dir, name, bytes) {
  const path = join(dir, name);
  writeFileSync(path, asBuffer(bytes));
  return path;
}

// `{ merged }` when clean. `{ conflict: true, conflicts, text }` when
// merge-file reports conflicts: its exit status is the conflict count
// (1 for one region, 2 or more for several, at most 127). `{ error }` when
// merge-file could not run. A conflict count is never an error.
export function threeWayMerge(base, ours, theirs) {
  const dir = mkdtempSync(join(tmpdir(), "wf-merge-"));
  try {
    const current = writeTemp(dir, "ours", ours);
    const baseFile = writeTemp(dir, "base", base);
    const other = writeTemp(dir, "theirs", theirs);
    const result = spawnSync("git", ["merge-file", "-p", current, baseFile, other], {
      encoding: "utf8",
      maxBuffer: DIFF_MAX_BUFFER,
    });
    const status = result.status;
    const conflictCount = Number.isInteger(status) && status >= 1 && status <= 127;
    if (result.error || result.signal || (!conflictCount && status !== 0)) {
      const fromError = typeof result.error === "string" ? result.error : result.error?.message;
      const detail = (fromError || (result.signal ? `killed by ${result.signal}` : "") || String(result.stderr || "").split("\n")[0] || `git merge-file exited ${status}`).trim();
      return { error: detail };
    }
    const text = String(result.stdout ?? "");
    if (conflictCount) return { conflict: true, conflicts: status, text };
    return { merged: text };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function unifiedDiffBytes(before, after, label, diffFromResult) {
  const dir = mkdtempSync(join(tmpdir(), "wf-diff-"));
  try {
    const leftPath = before == null ? "/dev/null" : writeTemp(dir, "before", before);
    const right = writeTemp(dir, "after", after);
    const result = spawnSync("git", ["diff", "--no-index", "--no-color", "--no-ext-diff", "--", leftPath, right], {
      encoding: "utf8",
      maxBuffer: DIFF_MAX_BUFFER,
    });
    return diffFromResult(result, label);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A fence longer than any backtick run in the text. Skill files contain
// ``` fences; a fence of the same length would end the block early.
function fence(text) {
  const raw = String(text ?? "");
  const body = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  let run = 0;
  let longest = 0;
  for (const char of body) {
    if (char === "`") {
      run += 1;
      if (run > longest) longest = run;
    } else run = 0;
  }
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}\n${body}\n${ticks}`;
}

function partBanner(part) {
  if (!part || part.count < 2) return "";
  return `Part ${part.index} of ${part.count} of the ${part.role}. Join the parts in order; together they are the whole ${part.role}.`;
}

function appendUpstream(lines, upstreamDiff) {
  if (!upstreamDiff) return;
  lines.push("", "Upstream change (previous shipped → this release):", "", upstreamDiff);
}

// One file's upgrade section: clean write, patch, conflict, or unresolved.
export function formatFileUpgrade(entry) {
  const { label, kind, upstreamDiff, merged, patch, oursText, theirsText, detail, part } = entry;
  const lines = [`### ${label}`];
  const banner = partBanner(part);
  if (banner) lines.push(banner);
  if (kind === "merged") {
    if (part?.mode === "append") {
      lines.push("Append this part to the file. Leave every line already in the file in place.", "", "Append to this file:", "", fence(merged));
    } else if (part?.count > 1) {
      lines.push("Replace the file with this part. Later parts append to it, in order.", "", "Write this file:", "", fence(merged));
    } else {
      lines.push("Three-way merge kept your customizations and applied the shipped change. Write this file:", "", fence(merged));
    }
  } else if (kind === "patched") {
    lines.push("Three-way merge kept your customizations and applied the shipped change. Apply this patch to the current file:", "", fence(patch));
  } else if (kind === "side") {
    if (detail) lines.push(detail, "");
    lines.push(part?.heading || "Your copy:", "", fence(merged));
  } else if (kind === "upstream") {
    lines.push("Upstream change (previous shipped → this release). This records what shipped, for review. Do not change any file from this part.", "", fence(merged));
  } else if (kind === "conflict") {
    lines.push(detail || "This file could not be merged automatically. Keep your customizations and take what you need from the shipped side. Do not guess.");
    lines.push("", "Your copy:", fence(oursText), "", "Shipped in this release:", fence(theirsText));
  } else {
    lines.push(detail || "The previous shipped version could not be recovered, so this file is unresolved. Compare both sides and merge yourself.");
    lines.push("", "Your copy:", fence(oursText), "", "Shipped in this release:", fence(theirsText));
  }
  if (kind !== "upstream" && kind !== "side") appendUpstream(lines, upstreamDiff);
  return lines.join("\n");
}

function cutPieces(text, size) {
  const slices = [];
  let start = 0;
  const step = Math.max(1, size);
  while (start < text.length) {
    let end = Math.min(text.length, start + step);
    if (end < text.length) {
      const nl = text.lastIndexOf("\n", end);
      if (nl > start) end = nl + 1;
    }
    if (end <= start) end = Math.min(text.length, start + step);
    slices.push(text.slice(start, end));
    start = end;
  }
  return slices;
}

// Split `text` so each rendered section fits in `room`. No piece is clipped.
function fitPieces(text, room, render) {
  if (!text) return [];
  let size = room;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const slices = cutPieces(text, size);
    const sections = slices.map((slice, index) => render(slice, index + 1, slices.length));
    if (sections.every((section) => section.length <= room)) return sections;
    size = Math.max(1, Math.floor(size * 0.7));
  }
  return cutPieces(text, 1).map((slice, index, slices) => render(slice, index + 1, slices.length));
}

function upstreamSections(entry, room) {
  if (!entry.upstreamDiff) return [];
  const one = formatFileUpgrade({ label: entry.label, kind: "upstream", merged: entry.upstreamDiff });
  if (one.length <= room) return [one];
  return fitPieces(entry.upstreamDiff, room, (slice, index, count) => formatFileUpgrade({
    label: entry.label,
    kind: "upstream",
    merged: slice,
    part: { index, count, role: "upstream change" },
  }));
}

function sideSections(entry, which, room) {
  const text = which === "ours" ? (entry.oursText ?? "") : (entry.theirsText ?? "");
  const heading = which === "ours" ? "Your copy:" : "Shipped in this release:";
  const role = which === "ours" ? "your copy" : "shipped file";
  const one = formatFileUpgrade({
    label: entry.label,
    kind: "side",
    merged: text,
    detail: which === "ours" ? entry.detail : "",
    part: { index: 1, count: 1, role, heading },
  });
  if (one.length <= room) return [one];
  return fitPieces(text, room, (slice, index, count) => formatFileUpgrade({
    label: entry.label,
    kind: "side",
    merged: slice,
    detail: which === "ours" && index === 1 ? entry.detail : "",
    part: { index, count, role, heading },
  }));
}

// Sections for one file, each at most `room` characters. A clean merge uses
// the exact file when that fits, otherwise the current→merged patch when
// that fits, otherwise as many slices as the file needs. Nothing is truncated.
export function packUpgrade(entry, room) {
  const limit = Math.max(1, room);
  if (entry.kind === "merged") {
    const whole = formatFileUpgrade(entry);
    if (whole.length <= limit) return [whole];
    if (entry.patch) {
      const patched = formatFileUpgrade({ ...entry, kind: "patched" });
      if (patched.length <= limit) return [patched];
      const barePatch = formatFileUpgrade({ ...entry, kind: "patched", upstreamDiff: "" });
      if (barePatch.length <= limit) return [barePatch, ...upstreamSections(entry, limit)];
    }
    const bareFile = formatFileUpgrade({ ...entry, kind: "merged", upstreamDiff: "" });
    if (bareFile.length <= limit) return [bareFile, ...upstreamSections(entry, limit)];
    const slices = fitPieces(entry.merged ?? "", limit, (slice, index, count) => formatFileUpgrade({
      label: entry.label,
      kind: "merged",
      merged: slice,
      part: { index, count, role: "merged file", mode: index === 1 ? "replace" : "append" },
    }));
    return [...slices, ...upstreamSections(entry, limit)];
  }
  const whole = formatFileUpgrade(entry);
  if (whole.length <= limit) return [whole];
  return [...sideSections(entry, "ours", limit), ...sideSections(entry, "theirs", limit), ...upstreamSections(entry, limit)];
}

export function wouldExceedClip(text) {
  return String(text ?? "").length > REWIRE_LIMIT;
}

export function toText(bytes) {
  return asBuffer(bytes).toString("utf8");
}
