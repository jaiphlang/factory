// The Delete link in a comment box: a click starts a countdown that a second
// click cancels; at 0 the comment is dropped. Nothing is stored meanwhile.

import { h } from "../lib/dom.js";

// A delete that waits `seconds` and can be cancelled. `tick(left)` runs on
// each second, `done()` at 0; the returned function cancels.
export function delayedDelete(seconds, tick, done) {
  let left = seconds;
  const timer = setInterval(() => {
    left -= 1;
    if (left > 0) return tick(left);
    clearInterval(timer);
    done();
  }, 1000);
  return () => clearInterval(timer);
}

const deleteText = (left) => `Deleting in ${left} s, click to cancel`;

// `deleting` maps note ids to the countdown in progress, so a redraw keeps it.
export function deleteLink({ note, short, deleting, redraw, drop, keepFocus }) {
  const label = (left) => (left ? deleteText(left) : "Delete");
  const labelFor = (left) => (left ? `${deleteText(left)}: comment on "${short}"` : `Delete comment on "${short}"`);
  const show = (button, left) => {
    button.textContent = label(left);
    button.setAttribute("aria-label", labelFor(left));
  };
  const button = h("button", {
    class: "small link",
    "data-anno": `${note.id}-delete`,
    "aria-label": labelFor(deleting.get(note.id)?.left),
    onmousedown: keepFocus,
    onclick: () => {
      const pending = deleting.get(note.id);
      if (pending) {
        pending.cancel();
        deleting.delete(note.id);
        pending.redraw(null);
        return;
      }
      const entry = { left: 5, button, redraw };
      entry.cancel = delayedDelete(5, (left) => {
        entry.left = left;
        show(entry.button, left);
      }, () => {
        deleting.delete(note.id);
        if (entry.button.isConnected === false) return;
        drop(note);
        entry.redraw(null);
      });
      deleting.set(note.id, entry);
      show(button, 5);
    },
  }, label(deleting.get(note.id)?.left));
  const pending = deleting.get(note.id);
  if (pending) Object.assign(pending, { button, redraw });
  return button;
}
