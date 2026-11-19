// The plan as blocks a reviewer can comment on in a right margin or strike
// out. The notes go back to triage as text with the free feedback.

import { h } from "../lib/dom.js";
import { prose } from "../lib/format.js";

// The top-level blocks of a plan, split the way prose() draws them: a
// heading, a paragraph, one list item, or a code block. `source` redraws the
// block on its own; `text` is how the feedback quotes it.
export function planBlocks(markdown) {
  const lines = String(markdown ?? "").split("\n");
  const blocks = [];
  let paragraph = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: "paragraph", source: paragraph.join("\n"), text: paragraph.join(" ") });
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim().startsWith("```")) {
      flush();
      const code = [];
      for (index += 1; index < lines.length && !lines[index].trim().startsWith("```"); index += 1) code.push(lines[index]);
      blocks.push({ kind: "code", source: ["```", ...code, "```"].join("\n"), text: code.join("\n") });
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      blocks.push({ kind: "heading", source: line, text: heading[2] });
    } else if (bullet) {
      flush();
      blocks.push({ kind: "item", source: `- ${bullet[1]}`, text: bullet[1] });
    } else if (!line.trim()) flush();
    else paragraph.push(line.trim());
  }
  flush();
  return blocks;
}

// A note belongs to a block by its place and its text, so an edited plan
// drops the notes on the blocks that changed.
const keyOf = (block, index) => `${index}:${block.text}`;
const quote = (text) => text.replace(/\s+/g, " ").trim();

// The notes that still match a block, in plan order.
export function annotations(blocks, notes) {
  return blocks.flatMap((block, index) => {
    const note = notes.get(keyOf(block, index));
    const comment = note?.comment.trim() ?? "";
    return note?.removed || comment ? [{ index, text: quote(block.text), removed: Boolean(note.removed), comment }] : [];
  });
}

// The change request: one line per removal and comment, then the free text
// under "Other feedback:". Free text alone is sent as it was typed.
export function toText(list, free = "") {
  const lines = list.flatMap((note) => [
    note.removed ? `- Remove: "${note.text}"` : null,
    note.comment ? `- Comment on "${note.text}": ${note.comment.replace(/\n/g, "\n  ")}` : null,
  ].filter(Boolean));
  if (!lines.length) return free;
  return free.trim() ? `${lines.join("\n")}\n\nOther feedback:\n${free.trim()}` : lines.join("\n");
}

// Notes by issue id, kept in memory across redraws: { notes, editing }.
const drafts = new Map();

function draftOf(id) {
  if (!drafts.has(id)) drafts.set(id, { notes: new Map(), editing: null });
  return drafts.get(id);
}

// The annotated plan of one issue. `render(markdown)` draws it; `onChange`
// runs after every comment or removal. Nothing is loaded from elsewhere.
export function annotatedPlan(id, onChange = () => {}) {
  const draft = draftOf(id);
  const root = h("div", { class: "annotated" });
  let blocks = [];
  const noteOf = (key) => draft.notes.get(key) ?? { removed: false, comment: "" };
  const update = (key, change) => {
    const next = { ...noteOf(key), ...change };
    if (next.removed || next.comment) draft.notes.set(key, next);
    else draft.notes.delete(key);
  };
  // Redraws every block, then focuses the control named `focus`.
  const redraw = (focus) => {
    draw();
    if (focus) root.querySelector(`[data-anno="${focus}"]`)?.focus?.();
    onChange();
  };

  const margin = (block, index) => {
    const key = keyOf(block, index);
    const note = noteOf(key);
    const short = quote(block.text).slice(0, 40);
    const tag = (name) => `${index}-${name}`;
    const close = () => {
      draft.editing = null;
      update(key, { comment: noteOf(key).comment.trim() });
      redraw(noteOf(key).comment ? tag("edit") : tag("comment"));
    };
    // Notes live in `drafts`, not data-keep: one keep key would collide across blocks.
    const input = () => {
      const node = h("textarea", { class: "short", "data-anno": tag("input"), "aria-label": `Comment on "${short}"`, value: note.comment,
        oninput: () => {
          update(key, { comment: node.value });
          onChange();
        },
        onkeydown: (event) => {
          if (event.key === "Escape") close();
        } });
      return node;
    };
    const editor = draft.editing === key
      ? h("div", { class: "anno-note" }, input(),
          h("div", { class: "row" }, h("button", { class: "small", "data-anno": tag("save"), onclick: close }, "Save")))
      : note.comment
        ? h("div", { class: "anno-note" }, h("p", {}, note.comment),
            h("div", { class: "row" },
              h("button", { class: "small", "data-anno": tag("edit"), onclick: () => {
                draft.editing = key;
                redraw(tag("input"));
              } }, "Edit"),
              h("button", { class: "small", "data-anno": tag("delete"), onclick: () => {
                update(key, { comment: "" });
                redraw(tag("comment"));
              } }, "Delete")))
        : null;
    return h("div", { class: "anno-margin" }, editor,
      h("div", { class: "anno-actions" },
        note.comment || draft.editing === key ? null : h("button", { class: "small", "data-anno": tag("comment"), "aria-label": `Comment on "${short}"`, onclick: () => {
          draft.editing = key;
          redraw(tag("input"));
        } }, "Comment"),
        h("button", { class: "small", "data-anno": tag("remove"), "aria-label": `${note.removed ? "Restore" : "Remove"} "${short}"`, onclick: () => {
          update(key, { removed: !note.removed });
          redraw(tag("remove"));
        } }, note.removed ? "Restore" : "Remove")));
  };

  const draw = () => root.replaceChildren(...blocks.map((block, index) => {
    const removed = noteOf(keyOf(block, index)).removed;
    return h("div", { class: `anno-row${removed ? " removed" : ""}` }, h("div", { class: "anno-body" }, prose(block.source)), margin(block, index));
  }));

  let drawn = null;
  return {
    node: root,
    render(markdown) {
      // Same text: keep the DOM so an open comment keeps focus across a poll.
      if (markdown === drawn) return root;
      drawn = markdown;
      blocks = planBlocks(markdown);
      draw();
      if (draft.editing != null) root.querySelector(`[data-anno$="-input"]`)?.focus?.();
      return root;
    },
    annotations: () => annotations(blocks, draft.notes),
    toText: (free) => toText(annotations(blocks, draft.notes), free),
    forget: () => drafts.delete(id),
  };
}
