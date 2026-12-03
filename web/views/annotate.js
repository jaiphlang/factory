// The plan as rendered text a reviewer marks up. Select a phrase and its note
// opens at once, focused; clicking away or Escape keeps what was typed. The
// note floats to the right of that block's text, which flows around it. Notes stay in memory across redraws and go back to
// triage as text with the free feedback, including a comment still open.

import { h } from "../lib/dom.js";
import { prose } from "../lib/format.js";
import { autoGrow, drawLines, watchLines } from "./anno-lines.js";
import { deleteLink } from "./anno-delete.js";
import { annotations, flat, planBlocks, toText } from "./anno-text.js";

export { annotations, planBlocks, toText };

// Notes by issue id, kept in memory across redraws: { notes, editing, seq }.
const drafts = new Map();

function draftOf(id) {
  if (!drafts.has(id)) drafts.set(id, { notes: new Map(), editing: null, seq: 0, deleting: new Map() });
  return drafts.get(id);
}

// One listener for whichever plan is on screen. A poll builds a new plan and
// takes over; the previous document, if the page replaced it, is left alone.
let active = null;
const KEYS = Symbol.for("jaiph.annotate.keys");

function onPlanKey(event) {
  active?.onKey(event);
}

function onPlanSelect(event) {
  active?.onSelect(event);
}

function bindKeys() {
  // Issue views are also drawn on the suite's fake document, which has no
  // listeners. A real page, and the plan tests, bind once.
  if (document[KEYS] || typeof document.addEventListener !== "function") return;
  document[KEYS] = true;
  document.addEventListener("keydown", onPlanKey);
  document.addEventListener("mouseup", onPlanSelect);
  document.addEventListener("keyup", onPlanSelect);
}

function textNodes(node, out = []) {
  if (node?.nodeType === 3) out.push(node);
  else for (const child of [...(node?.childNodes ?? [])]) textNodes(child, out);
  return out;
}

function inside(root, node) {
  for (let current = node; current; current = current.parentNode) if (current === root) return true;
  return false;
}

function ancestor(node, className) {
  for (let current = node; current; current = current.parentNode) {
    if (current.nodeType === 1 && String(current.className ?? "").split(/\s+/).includes(className)) return current;
  }
  return null;
}

function concealed(node) {
  for (let current = node; current; current = current.parentNode) if (current.hidden) return true;
  return false;
}

function point(nodes, container, offset) {
  if (!container) return null;
  if (container.nodeType === 3) {
    let pos = 0;
    for (const node of nodes) {
      if (node === container) return pos + offset;
      pos += node.textContent.length;
    }
    return null;
  }
  if (container.nodeType !== 1) return null;
  const kids = [...container.childNodes];
  if (offset >= kids.length) {
    const inner = textNodes(container);
    const origin = inner.length ? point(nodes, inner[0], 0) : null;
    return origin == null ? null : origin + inner.reduce((sum, node) => sum + node.textContent.length, 0);
  }
  const child = kids[offset];
  if (child.nodeType === 3) return point(nodes, child, 0);
  const first = textNodes(child)[0];
  return first ? point(nodes, first, 0) : null;
}

// How many earlier copies of `phrase` start before `start`, so two identical
// phrases in one block stay distinct.
function occurrenceAt(text, phrase, start) {
  let count = 0;
  let from = 0;
  while (from < start) {
    const at = text.indexOf(phrase, from);
    if (at < 0 || at >= start) break;
    count += 1;
    from = at + 1;
  }
  return count;
}

function locate(text, note) {
  if (text.slice(note.start, note.end) === note.quote) return note.start;
  let from = 0;
  for (let copy = 0; copy <= note.occurrence; copy += 1) {
    const at = text.indexOf(note.quote, from);
    if (at < 0) return -1;
    if (copy === note.occurrence) return at;
    from = at + 1;
  }
  return -1;
}

// Wrap the rendered characters [start, end) in marks. Offsets are into the
// block's text, so wrapping one phrase does not move the others.
function wrap(body, start, end, create) {
  const hits = [];
  let offset = 0;
  for (const node of textNodes(body)) {
    const len = node.textContent.length;
    const from = Math.max(start, offset);
    const to = Math.min(end, offset + len);
    if (from < to) hits.push({ node, localFrom: from - offset, localTo: to - offset });
    offset += len;
  }
  for (const hit of hits) {
    let target = hit.node;
    const keep = hit.localTo - hit.localFrom;
    if (hit.localFrom > 0) target = target.splitText(hit.localFrom);
    if (keep < target.textContent.length) target.splitText(keep);
    const mark = create();
    target.parentNode.insertBefore(mark, target);
    mark.appendChild(target);
  }
}

// The annotated plan of one issue. `render(markdown)` draws it; `onChange`
// runs after every comment change.
export function annotatedPlan(id, onChange = () => {}) {
  const draft = draftOf(id);
  const root = h("div", { class: "annotated" });
  let blocks = [];
  // A poll builds a new plan while the old composer is still focused. Copy its
  // text and caret first; data-anno ids are per plan, so ignore another issue.
  const live = document.activeElement;
  if (draft.editing && live?.getAttribute?.("data-issue") === id && live.getAttribute("data-anno") === `${draft.editing}-input`) {
    const open = draft.notes.get(draft.editing);
    if (open && typeof live.value === "string") {
      open.comment = live.value;
      draft.caret = [live.selectionStart ?? live.value.length, live.selectionEnd ?? live.value.length];
      draft.resume = true;
    }
  }
  const notesFor = (index, block) => [...draft.notes.values()]
    .filter((note) => note.index === index && note.blockText === block.text)
    .filter((note) => draft.editing === note.id || note.comment.trim())
    .sort((a, b) => a.start - b.start);
  const drop = (note) => {
    draft.notes.delete(note.id);
    if (draft.editing === note.id) draft.editing = null;
  };
  const focusOf = (note) => {
    if (!note || !draft.notes.has(note.id)) return null;
    if (draft.editing === note.id) return `${note.id}-input`;
    return note.comment.trim() ? `${note.id}-mark` : null;
  };
  const redraw = (focus) => {
    draw();
    const node = focus ? root.querySelector(`[data-anno="${focus}"]`) : null;
    node?.focus?.();
    if (String(focus).endsWith("-input")) node?.setSelectionRange?.(node.value.length, node.value.length);
    onChange();
  };
  // Keep the comment as typed, trimmed. `refocus` returns the caret to the
  // phrase (Escape); clicking away leaves focus where the reviewer put it.
  const close = (note, refocus = true) => {
    note.comment = note.comment.trim();
    draft.editing = null;
    if (!note.comment) drop(note);
    redraw(refocus ? focusOf(note) : null);
  };
  const edit = (note) => {
    draft.editing = note.id;
    redraw(`${note.id}-input`);
  };

  // A press on a note must not blur the open field first: the redraw would
  // replace the control before its click lands.
  const keepFocus = (event) => event.preventDefault?.();

  // Notes whose delete is counting down live in the draft, so a rebuilt plan
  // shows the same count and the countdown never outlives its box.
  const deleting = draft.deleting;

  const marginNote = (note) => {
    const short = flat(note.quote).slice(0, 40);
    if (draft.editing === note.id) {
      const input = h("textarea", {
        class: "short",
        "data-anno": `${note.id}-input`,
        "data-issue": id,
        "aria-label": `Comment on "${short}"`,
        value: note.comment,
        oninput: () => {
          note.comment = input.value;
          autoGrow(input);
          drawLines(root);
          onChange();
        },
        onkeydown: (event) => {
          if (event.key === "Escape") close(note);
        },
        // A poll replaces this field and may blur it; only this plan's live
        // field closes the note.
        onblur: () => {
          if (input.isConnected === false || active?.onKey !== onKey || draft.editing !== note.id) return;
          close(note, false);
        },
      });
      autoGrow(input);
      return h("div", { class: "anno-note editing", "data-anno": note.id }, input);
    }
    return h("div", { class: "anno-note", "data-anno": note.id },
      h("p", { "data-anno": `${note.id}-text`, onmousedown: keepFocus, onclick: () => edit(note) }, note.comment.trim()),
      h("div", { class: "anno-actions" },
        deleteLink({ note, short, deleting, redraw, drop, keepFocus })));
  };

  const markFor = (note) => {
    let placed = false;
    const open = () => edit(note);
    return () => {
      const attrs = {
        class: draft.editing === note.id || note.comment.trim() ? "anno-mark comment" : "anno-mark",
        "data-anno": `${note.id}-mark`,
        onmousedown: keepFocus,
        onclick: open,
        onkeydown: (event) => {
          if (event.key !== "Enter") return;
          event.preventDefault?.();
          open();
        },
      };
      if (!placed) attrs.tabindex = "0";
      placed = true;
      return h("mark", attrs);
    };
  };

  const draw = () => {
    root.replaceChildren(...blocks.map((block, index) => {
      const body = h("div", { class: "anno-body" }, prose(block.source));
      const text = textNodes(body).map((node) => node.textContent).join("");
      const ranges = notesFor(index, block).flatMap((note) => {
        const at = locate(text, note);
        if (at < 0) return [];
        note.start = at;
        note.end = at + note.quote.length;
        return [{ note, at, end: note.end }];
      }).sort((a, b) => b.at - a.at);
      for (const range of ranges) wrap(body, range.at, range.end, markFor(range.note));
      return h("div", { class: "anno-block", "data-kind": block.kind }, ...notesFor(index, block).map(marginNote), body);
    }));
    drawLines(root);
  };

  // The phrase under the caret, when the selection sits inside one block.
  const picked = () => {
    const sel = document.getSelection?.();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const startBody = ancestor(range.startContainer, "anno-body");
    const endBody = ancestor(range.endContainer, "anno-body");
    if (!startBody || startBody !== endBody || !inside(root, startBody) || concealed(startBody)) return null;
    const index = [...root.childNodes].indexOf(startBody.parentNode);
    const block = blocks[index];
    if (!block) return null;
    const nodes = textNodes(startBody);
    const start = point(nodes, range.startContainer, range.startOffset);
    const end = point(nodes, range.endContainer, range.endOffset);
    if (start == null || end == null || start === end) return null;
    const [from, to] = start < end ? [start, end] : [end, start];
    const text = nodes.map((node) => node.textContent).join("");
    const quote = text.slice(from, to);
    if (!quote.trim()) return null;
    return { index, blockText: block.text, occurrence: occurrenceAt(text, quote, from), quote, start: from, end: to };
  };

  const findNote = (spec) => [...draft.notes.values()].find((note) =>
    note.index === spec.index && note.blockText === spec.blockText && note.occurrence === spec.occurrence && note.quote === spec.quote);

  const inPlan = (node) => inside(root, node) && !concealed(node);
  const selectionInside = () => {
    const sel = document.getSelection?.();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
    const range = sel.getRangeAt(0);
    return inPlan(range.startContainer) && inPlan(range.endContainer);
  };
  // A selection or focus inside the plan swallows keys that would otherwise
  // reach the shortcut layer (reject, send back, leave the page).
  const onKey = (event) => {
    if (root.isConnected === false) return;
    const tag = event.target?.tagName;
    if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT" || tag === "BUTTON") return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
    // Issue ids are links. A focused link takes shortcuts unless the
    // selection sits in the plan too.
    if (tag === "A" && !(inPlan(event.target) && selectionInside())) return;
    if (!selectionInside() && !(tag !== "A" && inPlan(event.target))) return;
    const typing = event.key.length === 1 && event.key.trim();
    if (!typing && event.key !== "Delete" && event.key !== "Backspace") return;
    event.preventDefault?.();
    event.stopPropagation?.();
  };

  // The end of a selection (mouse up, or Shift plus a cursor key) opens the
  // note. The same phrase reopens its note; one overlapping another is ignored.
  const onSelect = (event) => {
    if (root.isConnected === false) return;
    if (event.type === "keyup" && !(event.shiftKey && /^(Arrow|Home$|End$|Page)/.test(event.key))) return;
    const tag = event.target?.tagName;
    if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT") return;
    const spec = picked();
    if (!spec) return;
    const exact = findNote(spec);
    const overlaps = [...draft.notes.values()].some((note) => note !== exact && note.index === spec.index
      && note.blockText === spec.blockText && note.start < spec.end && spec.start < note.end);
    if (overlaps) return;
    const note = exact ?? { id: `n${draft.seq += 1}`, comment: "", ...spec };
    const previous = draft.editing && draft.editing !== note.id ? draft.notes.get(draft.editing) : null;
    if (previous) {
      previous.comment = previous.comment.trim();
      if (!previous.comment) drop(previous);
    }
    draft.notes.set(note.id, note);
    draft.editing = note.id;
    document.getSelection?.()?.removeAllRanges?.();
    redraw(`${note.id}-input`);
  };

  bindKeys();
  watchLines(root);
  active = { onKey, onSelect };
  let drawn = null;
  return {
    node: root,
    render(markdown) {
      if (markdown === drawn) return root;
      drawn = markdown;
      blocks = planBlocks(markdown);
      draw();
      const editing = draft.resume ? draft.editing : null;
      const caret = draft.caret;
      draft.resume = false;
      if (!editing) return root;
      const node = root.querySelector(`[data-anno="${editing}-input"]`);
      // After the new card is mounted: restore the caret, unless the reviewer
      // has moved to another field (that focus belongs to data-keep).
      setTimeout(() => {
        if (!node || node.isConnected === false) return;
        const active = document.activeElement;
        const other = active && active !== node && (active.tagName === "TEXTAREA" || active.tagName === "INPUT" || active.tagName === "SELECT");
        if (other && active.getAttribute?.("data-anno") !== `${editing}-input`) return;
        node.focus?.();
        node.setSelectionRange?.(caret?.[0] ?? node.value.length, caret?.[1] ?? node.value.length);
      }, 0);
      return root;
    },
    annotations: () => annotations(blocks, draft.notes),
    toText: (free) => toText(annotations(blocks, draft.notes), free),
    forget: () => {
      for (const pending of draft.deleting.values()) pending.cancel();
      drafts.delete(id);
      if (active?.onKey === onKey) active = null;
    },
  };
}
