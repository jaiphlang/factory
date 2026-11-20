// Place plan-approval margin notes so a tall note continues beside later
// blocks instead of stretching its paragraph, and draw a line from the
// highlighted phrase, along its underline and across the gutter, to the note. No-op where the DOM has no layout.

const NS = "http://www.w3.org/2000/svg";
export const NOTE_GAP = 4;
const NOTE_INSET = 8;

function className(node) {
  return String(node?.className?.baseVal ?? node?.className ?? "");
}

function withClass(node, name) {
  return node?.nodeType === 1 && className(node).split(/\s+/).includes(name);
}

function notesOf(root) {
  return [...root.childNodes].flatMap((row) => (withClass(row, "anno-row") ? [...row.childNodes] : []))
    .flatMap((child) => (withClass(child, "anno-margin") ? [...child.childNodes] : []))
    .filter((node) => withClass(node, "anno-note"));
}

function rowOf(note) {
  let node = note;
  while (node && !withClass(node, "anno-row")) node = node.parentNode;
  return node;
}

function bodyOf(note) {
  return [...(rowOf(note)?.childNodes ?? [])].find((node) => withClass(node, "anno-body"));
}

function desktop() {
  return typeof matchMedia !== "function" || matchMedia("(min-width: 901px)").matches;
}

function linksOf(root) {
  return [...root.childNodes].find((node) => withClass(node, "anno-links")) ?? null;
}

function ensureLinks(root) {
  let svg = linksOf(root);
  if (svg) return svg;
  if (typeof document.createElementNS !== "function") return null;
  svg = document.createElementNS(NS, "svg");
  svg.setAttribute("class", "anno-links");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  root.append(svg);
  return svg;
}

function clearLinks(svg) {
  while (svg?.lastChild) svg.removeChild(svg.lastChild);
}

function reset(root) {
  for (const note of notesOf(root)) note.style.top = "";
  root.style.minHeight = "";
  clearLinks(linksOf(root));
}

// Stack notes below each other, each starting at its phrase unless the
// previous note still occupies that slot.
export function placeNotes(items, gap = NOTE_GAP) {
  let cursor = Number.NEGATIVE_INFINITY;
  return items.map((item) => {
    const top = Math.max(item.markTop, cursor);
    cursor = top + item.noteHeight + gap;
    return { ...item, top };
  });
}

export function linkPath({ fromX, fromY, elbowX, toX, toY }) {
  const x = elbowX ?? (fromX + toX) / 2;
  const n = (value) => value.toFixed(1);
  return `M${n(fromX)},${n(fromY)} H${n(x)} V${n(toY)} H${n(toX)}`;
}

export function layoutNotes(root) {
  if (!root?.getBoundingClientRect) return;
  const rootRect = root.getBoundingClientRect();
  if (!rootRect.width) return;
  if (!desktop()) {
    reset(root);
    return;
  }
  const originX = rootRect.left;
  const originY = rootRect.top;
  const items = [];
  for (const note of notesOf(root)) {
    const id = note.getAttribute("data-anno");
    const mark = id ? root.querySelector(`[data-anno="${id}-mark"]`) : null;
    const body = bodyOf(note);
    const margin = note.parentNode;
    if (!mark?.getBoundingClientRect || !body?.getBoundingClientRect || !margin?.getBoundingClientRect) continue;
    const markRect = mark.getBoundingClientRect();
    const bodyRect = body.getBoundingClientRect();
    const marginRect = margin.getBoundingClientRect();
    items.push({
      note,
      markTop: markRect.top - originY,
      noteHeight: note.getBoundingClientRect().height || note.offsetHeight || 0,
      marginTop: marginRect.top - originY,
      markRight: markRect.right - originX,
      markBottom: markRect.bottom - originY,
      bodyRight: bodyRect.right - originX,
      toX: marginRect.left - originX,
    });
  }
  if (!items.length) {
    reset(root);
    return;
  }
  const placed = placeNotes(items);
  for (const item of placed) item.note.style.top = `${item.top - item.marginTop}px`;
  const last = placed[placed.length - 1];
  const bottom = last.top + last.noteHeight;
  const minHeight = `${Math.ceil(Math.max(rootRect.height, bottom))}px`;
  if (root.style.minHeight !== minHeight) root.style.minHeight = minHeight;
  const svg = ensureLinks(root);
  if (!svg) return;
  clearLinks(svg);
  const height = Math.max(rootRect.height, bottom);
  svg.setAttribute("viewBox", `0 0 ${rootRect.width} ${height}`);
  svg.setAttribute("width", String(rootRect.width));
  svg.setAttribute("height", String(height));
  for (const item of placed) {
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", linkPath({
      fromX: item.markRight,
      fromY: item.markBottom - 1,
      elbowX: Math.max(item.markRight, (item.bodyRight + item.toX) / 2),
      toX: item.toX,
      toY: item.top + NOTE_INSET,
    }));
    svg.append(path);
  }
}

export function watchLayout(root) {
  const run = () => {
    if (root.isConnected === false) return;
    layoutNotes(root);
  };
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(run) : null;
  const listen = () => {
    ro?.disconnect();
    run();
    if (!ro) return;
    ro.observe(root);
    for (const note of notesOf(root)) ro.observe(note);
  };
  return {
    refresh: () => {
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(listen);
      else listen();
    },
    stop: () => ro?.disconnect(),
  };
}
