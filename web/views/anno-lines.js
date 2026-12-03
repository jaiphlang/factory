// What the annotated plan measures: the thin line from the end of a
// highlighted phrase to its margin note, and the note editor growing with its
// text. Lines are an overlay inside `.annotated`, redrawn after every draw,
// on resize and when the editor grows; under 900px the notes sit above the
// block and no line is drawn.

const WIDE = "(min-width: 901px)";

// A straight line from one point to another as a box rotated about its start.
export function lineBox(from, to) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  return { left: from.x, top: from.y, width: Math.hypot(dx, dy), angle: Math.atan2(dy, dx) * 180 / Math.PI };
}

// Fit a textarea to its text: no inner scrollbar, no resize handle.
export function autoGrow(input) {
  if (!input?.style) return;
  input.style.height = "auto";
  if (input.scrollHeight > 0) input.style.height = `${input.scrollHeight}px`;
}

function wide() {
  return typeof window.matchMedia !== "function" || window.matchMedia(WIDE).matches;
}

export function drawLines(root) {
  if (typeof root?.getBoundingClientRect !== "function" || typeof root.querySelectorAll !== "function") return;
  for (const old of root.querySelectorAll(".anno-lines")) old.remove();
  if (!wide()) return;
  const origin = root.getBoundingClientRect();
  const overlay = document.createElement("div");
  overlay.className = "anno-lines";
  overlay.setAttribute("aria-hidden", "true");
  for (const note of root.querySelectorAll(".anno-note")) {
    const id = note.getAttribute("data-anno");
    const marks = root.querySelectorAll(`.anno-mark.comment[data-anno="${id}-mark"]`);
    const mark = marks[marks.length - 1];
    if (!mark) continue;
    const rects = mark.getClientRects?.() ?? [];
    const end = rects.length ? rects[rects.length - 1] : mark.getBoundingClientRect();
    if (!end.width && !end.height) continue;
    const box = note.getBoundingClientRect();
    const { left, top, width, angle } = lineBox(
      { x: end.right - origin.left, y: (end.top + end.bottom) / 2 - origin.top },
      { x: box.left - origin.left, y: box.top + 12 - origin.top },
    );
    if (width < 1) continue;
    const line = document.createElement("div");
    line.className = "anno-line";
    line.style.cssText = `left:${left}px;top:${top}px;width:${width}px;transform:rotate(${angle}deg)`;
    overlay.append(line);
  }
  root.append(overlay);
}

// Redraw the lines whenever the plan's box changes size, which includes its
// first layout (the editor is grown then too, as it had no height before it
// was on the page).
export function watchLines(root) {
  if (typeof ResizeObserver !== "function") return;
  const watcher = new ResizeObserver(() => {
    if (root.isConnected === false) return watcher.disconnect();
    for (const input of root.querySelectorAll("textarea")) autoGrow(input);
    drawLines(root);
  });
  watcher.observe(root);
}
