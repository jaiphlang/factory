// A patch as files you can open: "Key changes" on top (cited excerpts, or for
// older issues the marked files), then the full diff under "All changes".

import { emptyState, h } from "./dom.js";
import { highlight } from "./highlight.js";

// Full files a human opened from a diff, by issue and path, so they stay
// open when the page redraws.
const fullFiles = new Map();
// Key-change diffs a human expanded past their excerpt, by issue and path.
const wholeDiffs = new Set();
// The most rows a highlighted file shows before "Show whole diff".
export const EXCERPT_ROWS = 20;
// Lines of the diff shown on either side of a cited range.
export const EXCERPT_CONTEXT = 2;

const MEDIA = {
  img: /\.(png|jpe?g|gif|webp|svg)$/i,
  audio: /\.(mp3|wav|ogg)$/i,
  video: /\.(mp4|webm)$/i,
};

// With `num` (a string, possibly blank) the row gets a line-number gutter.
function diffRow(raw, path, num = null) {
  const hunk = raw.startsWith("@@");
  const kind = hunk ? "hunk" : raw.startsWith("+") ? "add" : raw.startsWith("-") ? "del" : "";
  const marked = !hunk && /^[-+ ]/.test(raw);
  return h("div", { class: num === null ? kind : `${kind} full`.trim() }, num === null ? null : h("span", { class: "ln" }, num), marked ? raw[0] : null, hunk ? raw || " " : highlight(marked ? raw.slice(1) : raw, path));
}

function rowId(row) {
  return row.getAttribute?.("id") || row.attrs?.id || "";
}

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

function parseDiff(text) {
  const lines = String(text).split("\n");
  const files = [];
  let current = null;
  let line = 0;
  let oldLine = 0;
  for (const raw of lines.slice(0, 6000)) {
    if (raw.startsWith("diff --git")) {
      current = { path: / b\/(.*)$/.exec(raw)?.[1] ?? raw, rows: [], meta: [], hunks: [], added: new Set(), deleted: false, added_file: false };
      files.push(current);
      continue;
    }
    if (!current) continue;
    // `git format-patch` ends the mail with "-- " and a version line.
    if (raw === "-- ") break;
    if (raw.startsWith("deleted file")) current.deleted = true;
    if (raw.startsWith("new file")) current.added_file = true;
    if (/^(index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(raw)) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(raw);
    let meta;
    if (hunk) {
      oldLine = Number(hunk[1]);
      line = Number(hunk[2]);
      current.hunks.push({ rows: [], changes: 0 });
      meta = { kind: "hunk", hunk: current.hunks.length - 1, raw };
    } else if (raw.startsWith("+")) {
      meta = { kind: "add", hunk: current.hunks.length - 1, newLine: line, raw };
      current.added.add(line);
      line += 1;
    } else if (raw.startsWith("-")) {
      meta = { kind: "del", hunk: current.hunks.length - 1, oldLine, at: line, raw };
      oldLine += 1;
    } else if (!raw.startsWith("\\")) {
      meta = { kind: "ctx", hunk: current.hunks.length - 1, newLine: line, oldLine, raw };
      line += 1;
      oldLine += 1;
    } else {
      meta = { kind: "mark", hunk: current.hunks.length - 1, raw };
    }
    const row = diffRow(raw, current.path);
    current.rows.push(row);
    current.meta.push(meta);
    const last = current.hunks.at(-1);
    if (last) {
      last.rows.push(row);
      if (meta.kind === "add" || meta.kind === "del") last.changes += 1;
    }
  }
  return { files, truncated: lines.length > 6000, total: lines.length };
}

// The new-side line a row belongs to, or the old side when the file is deleted.
function lineOf(file, meta) {
  if (!meta || meta.kind === "hunk" || meta.kind === "mark") return null;
  if (file.deleted) return meta.oldLine ?? null;
  return meta.kind === "del" ? meta.at : meta.newLine;
}

// Cited rows plus a few lines of context, staying inside that hunk.
function windowOf(file, item) {
  const hits = [];
  file.meta.forEach((meta, index) => {
    const number = lineOf(file, meta);
    if (number !== null && number >= item.start && number <= item.end) hits.push(index);
  });
  if (hits.length === 0) return null;
  const hunk = file.meta[hits[0]].hunk;
  let first = hits[0];
  let last = hits[hits.length - 1];
  let pad = 0;
  for (let index = first - 1; index >= 0 && pad < EXCERPT_CONTEXT; index -= 1) {
    const meta = file.meta[index];
    if (!meta || meta.hunk !== hunk) break;
    first = index;
    if (meta.kind === "hunk") break;
    pad += 1;
  }
  pad = 0;
  for (let index = last + 1; index < file.meta.length && pad < EXCERPT_CONTEXT; index += 1) {
    const meta = file.meta[index];
    if (!meta || meta.hunk !== hunk || meta.kind === "hunk") break;
    last = index;
    pad += 1;
  }
  return { first, last, anchor: hits[0] };
}

// The new-side number of a row for the excerpt gutter: blank for a deleted
// line (and for context in a deleted file, whose lines are all old-side).
function gutter(file, meta) {
  if (meta.kind === "del" && !file.deleted) return "";
  return String(file.deleted ? meta.oldLine ?? "" : meta.newLine ?? "");
}

// One cited range: the description above a box whose header is the file name,
// linking to that place in the full diff, over the cited lines with numbers.
function citedView(file, item, span, id, all) {
  const rows = [];
  for (let index = span.first; index <= span.last; index += 1) {
    const meta = file.meta[index];
    rows.push(diffRow(meta.raw, file.path, meta.kind === "hunk" || meta.kind === "mark" ? null : gutter(file, meta)));
  }
  return h("div", { class: "diff-item" },
    item.note ? h("p", { class: "diff-desc" }, `${String(item.note).replace(/[.:\s]+$/, "")}:`) : null,
    h("div", { class: "diff-excerpt" },
      h("a", { class: "diff-path", href: `#${id}`, onclick: (event) => {
        event.preventDefault();
        all.open = true;
        document.getElementById?.(id)?.scrollIntoView?.({ block: "center" });
      } }, file.path),
      h("div", { class: "diff-body" }, rows)));
}

// Excerpts whose lines are in the diff. A range the diff does not contain
// is skipped, never shown from the top of the file.
function citedItems(files, keyChanges, all) {
  const shown = [];
  keyChanges.kept.forEach((item, index) => {
    const file = files.find((one) => one.path === item.path);
    const span = file && windowOf(file, item);
    if (!span) return;
    const row = file.rows[span.anchor];
    let id = rowId(row);
    if (!id) {
      id = `kc-${index}`;
      row.setAttribute("id", id);
    }
    shown.push(citedView(file, item, span, id, all));
  });
  return shown;
}

// Files the reviewer marked, with each note above its box. Empty when none
// of the marked files are in the patch.
function highlightItems(files, highlights, key, load, rawUrl) {
  // `files` is a fresh parse: a row element can sit in one place only, and All changes holds the originals.
  const notes = new Map();
  for (const item of Array.isArray(highlights) ? highlights : []) {
    if (typeof item?.path === "string" && !notes.has(item.path)) notes.set(item.path, String(item.note ?? ""));
  }
  return [...notes.keys()].map((path) => files.find((file) => file.path === path)).filter(Boolean)
    .map((file) => h("div", { class: "diff-item" },
      notes.get(file.path) ? h("p", { class: "diff-desc" }, notes.get(file.path)) : null,
      fileView(file, "", `${key}:key`, load, rawUrl, true)));
}

// Two parts: "Key changes" (always visible) and "All changes", the full diff,
// collapsed only when the line limit cut it. `keyChanges` ({ kept, dropped }
// from the factory) gives cited excerpts and ignores file highlights; with no
// list, `highlights` fills Key changes with whole files.
export function diffView(text, { key = "", load = null, rawUrl = null, highlights = [], keyChanges = null } = {}) {
  const root = h("div");
  const { files, truncated, total } = parseDiff(text);
  const all = h("details", { class: "diff-all", open: truncated ? null : true },
    h("summary", {}, h("h2", {}, "All changes")),
    files.map((file) => fileView(file, "", key, load, rawUrl)),
    files.length === 0 ? emptyState("The diff is empty.") : null);
  const cited = keyChanges && typeof keyChanges === "object" && Array.isArray(keyChanges.kept);
  const items = cited ? citedItems(files, keyChanges, all) : highlightItems(parseDiff(text).files, highlights, key, load, rawUrl);
  if (items.length) root.append(h("section", { class: "diff-group" }, h("h2", {}, "Key changes"), items));
  if (truncated) root.append(h("p", { class: "muted" }, `Showing the first 6000 of ${total} lines.`));
  root.append(all);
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
