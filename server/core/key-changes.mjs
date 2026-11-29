// The excerpts a builder cites for the patch panel, and the reviewer's
// replacement. Display only: a missing or malformed list is no list, and
// nothing here changes whether a patch merges.
//
// A range is kept only when it lies inside one changed hunk of that path.
// Line numbers are the new side of the file, or the old side when the file
// is deleted. They are never rewritten when the patch is replayed.

const MAX_ITEMS = 8;
// An excerpt is the few lines that carry a change, never a whole file: a
// longer range is dropped (cutting it would misquote it), and the excerpts
// stop once their lines reach the total.
export const MAX_RANGE_LINES = 40;
export const MAX_TOTAL_LINES = 120;
const NOTE_LIMIT = 300;

const oneLine = (text) => {
  const value = String(text).replace(/\s+/g, " ").trim();
  return value.length > NOTE_LIMIT ? `${value.slice(0, NOTE_LIMIT - 1)}…` : value;
};

function lineNo(value) {
  if (typeof value === "boolean") return null;
  const text = typeof value === "number" && Number.isInteger(value) ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^\d+$/.test(text)) return null;
  const number = Number(text);
  return number >= 1 ? number : null;
}

function asList(raw) {
  let value = raw;
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) return null;
    try {
      value = JSON.parse(text);
    } catch {
      return null;
    }
  }
  return Array.isArray(value) ? value : null;
}

function readItem(entry) {
  if (!entry || typeof entry !== "object" || typeof entry.path !== "string") return null;
  const path = entry.path.trim();
  const start = lineNo(entry.start);
  const end = lineNo(entry.end);
  if (!path || start === null || end === null || end < start) return null;
  const note = typeof entry.note === "string" ? oneLine(entry.note) : "";
  return { path, start, end, note };
}

// The cited list, or null when the field is missing or not a usable list.
// An empty array is a list that cites nothing. A non-empty array with no
// usable item is malformed, so the caller keeps whatever it had.
export function readCited(raw) {
  const list = asList(raw);
  if (list === null) return null;
  const items = [];
  const seen = new Set();
  for (const entry of list) {
    if (items.length === MAX_ITEMS) break;
    const item = readItem(entry);
    if (!item) continue;
    const key = `${item.path}\0${item.start}\0${item.end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }
  if (items.length === 0 && list.length > 0) return null;
  return items;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

// Each file's changed hunks, with the line span on each side. A hunk with
// no added or deleted line is not a change.
function filesOf(text) {
  const files = [];
  let file = null;
  let hunk = null;
  let oldLeft = 0;
  let newLeft = 0;
  const open = (header) => {
    const oldStart = Number(header[1]);
    const oldCount = header[2] === undefined ? 1 : Number(header[2]);
    const newStart = Number(header[3]);
    const newCount = header[4] === undefined ? 1 : Number(header[4]);
    hunk = {
      oldStart: oldCount === 0 ? 0 : oldStart,
      oldEnd: oldCount === 0 ? -1 : oldStart + oldCount - 1,
      newStart: newCount === 0 ? 0 : newStart,
      newEnd: newCount === 0 ? -1 : newStart + newCount - 1,
      changed: false,
    };
    file.hunks.push(hunk);
    oldLeft = oldCount;
    newLeft = newCount;
  };
  for (const line of String(text).split("\n")) {
    if (line === "-- ") break;
    if (line.startsWith("diff --git ")) {
      file = { path: / b\/(.*)$/.exec(line)?.[1] ?? "", deleted: false, hunks: [] };
      files.push(file);
      hunk = null;
      oldLeft = 0;
      newLeft = 0;
      continue;
    }
    if (!file) continue;
    if (hunk && (oldLeft > 0 || newLeft > 0)) {
      if (line.startsWith("\\")) continue;
      if (line.startsWith("+")) {
        hunk.changed = true;
        newLeft -= 1;
        continue;
      }
      if (line.startsWith("-")) {
        hunk.changed = true;
        oldLeft -= 1;
        continue;
      }
      if (line.startsWith(" ") || line === "") {
        oldLeft -= 1;
        newLeft -= 1;
        continue;
      }
    }
    const header = HUNK.exec(line);
    if (header) {
      open(header);
      continue;
    }
    if (line.startsWith("deleted file") || line.startsWith("+++ /dev/null")) file.deleted = true;
  }
  return files;
}

function inside(file, start, end) {
  return file.hunks.some((hunk) => {
    if (!hunk.changed) return false;
    const from = file.deleted ? hunk.oldStart : hunk.newStart;
    const to = file.deleted ? hunk.oldEnd : hunk.newEnd;
    return start >= from && end <= to;
  });
}

const span = (item) => item.end - item.start + 1;

// The ranges within the line limits, in order, and how many were left out.
function withinLimits(items) {
  const kept = [];
  let total = 0;
  for (const item of items) {
    if (span(item) > MAX_RANGE_LINES || total + span(item) > MAX_TOTAL_LINES) continue;
    total += span(item);
    kept.push(item);
  }
  return { kept, over: items.length - kept.length };
}

// `{ cited, kept, dropped }` for a list readCited already accepted.
export function checkCited(cited, patchText) {
  const files = filesOf(patchText);
  const inPatch = [];
  let dropped = 0;
  for (const item of cited) {
    const file = files.find((one) => one.path === item.path);
    if (file && inside(file, item.start, item.end)) inPatch.push(item);
    else dropped += 1;
  }
  const { kept, over } = withinLimits(inPatch);
  return { cited, kept, dropped: dropped + over };
}

// A stored list with the line limits applied, for lists kept before them.
export function limitKeyChanges(current) {
  if (!current || !Array.isArray(current.kept)) return current ?? null;
  const { kept, over } = withinLimits(current.kept);
  return over ? { ...current, kept, dropped: (current.dropped ?? 0) + over } : current;
}

// The checked list, or null when `raw` is not a usable list.
export function keyChangesFrom(raw, patchText) {
  const cited = readCited(raw);
  if (cited === null) return null;
  return checkCited(cited, patchText);
}

// The same cited numbers against a replacement patch. Nothing is remapped.
export function recheckKeyChanges(current, patchText) {
  if (!current || !Array.isArray(current.cited)) return null;
  return checkCited(current.cited, patchText);
}

// What an issue stores after a build, a review, or a replaced patch.
// "build" replaces the list and treats a missing or malformed one as none.
// "review" keeps the current list when the result omits the field, gives
// [] (the reviewer keeps the builder's list) or it cannot be read.
// "patch" checks the current numbers against the new patch unless the
// result carries a usable replacement.
export function takeKeyChanges(current, result, patchText, mode) {
  const kept = mode === "review" && Array.isArray(result?.key_changes) && result.key_changes.length === 0;
  const has = Boolean(result) && Object.hasOwn(result, "key_changes") && !kept;
  if (has) {
    const next = keyChangesFrom(result.key_changes, patchText);
    if (next) return next;
    if (mode === "build") return null;
  } else if (mode === "build") return null;
  if (mode === "patch" && current) return recheckKeyChanges(current, patchText);
  return current ?? null;
}
