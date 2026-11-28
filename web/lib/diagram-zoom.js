// Zoom, fit and pan for a Mermaid diagram shown as an image. The picture
// stays an <img>; scale and offset are CSS. See docs/diagrams.md.

import { h } from "./dom.js";

const MIN = 0.25;
const MAX = 4;
const STEP = 1.25;

function tool(label, text, onclick) {
  return h("button", { type: "button", class: "small", "aria-label": label, title: label, onclick }, text);
}

function apply(image, viewport, scale, x, y, baseHeight) {
  image.style ??= {};
  viewport.style ??= {};
  // The box grows with the zoom and never shrinks below its height at zoom 1.
  viewport.style.height = scale === 1 || !baseHeight ? "" : `${Math.round(baseHeight * Math.max(1, scale))}px`;
  const fitted = scale === 1;
  image.style.transform = fitted ? "" : `translate(${x}px, ${y}px) scale(${scale})`;
  viewport.className = fitted ? "diagram-viewport" : "diagram-viewport is-zoomed";
}

// Toolbar plus a viewport around the image. At scale 1 the picture is the
// same as today; above or below that, pointer drag pans it.
export function zoomable(image) {
  let scale = 1;
  let x = 0;
  let y = 0;
  let drag = null;
  let baseHeight = 0;
  image.setAttribute("draggable", "false");
  const viewport = h("div", { class: "diagram-viewport" }, image);
  const clamp = (next) => {
    if (scale === 1) baseHeight = viewport.offsetHeight || 0;
    scale = Math.min(MAX, Math.max(MIN, next));
    if (scale === 1) {
      x = 0;
      y = 0;
      drag = null;
    }
    apply(image, viewport, scale, x, y, baseHeight);
  };

  viewport.addEventListener("pointerdown", (event) => {
    if (scale === 1 || (event.button ?? 0) !== 0) return;
    drag = { x: event.clientX, y: event.clientY };
    viewport.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  });
  viewport.addEventListener("pointermove", (event) => {
    if (!drag) return;
    x += event.clientX - drag.x;
    y += event.clientY - drag.y;
    drag = { x: event.clientX, y: event.clientY };
    apply(image, viewport, scale, x, y, baseHeight);
    event.preventDefault();
  });
  const stop = () => { drag = null; };
  viewport.addEventListener("pointerup", stop);
  viewport.addEventListener("pointercancel", stop);
  viewport.addEventListener("lostpointercapture", stop);
  viewport.addEventListener("wheel", (event) => {
    if (!(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    clamp(scale * (event.deltaY < 0 ? STEP : 1 / STEP));
  }, { passive: false });

  return [
    h("div", { class: "diagram-tools" },
      tool("Zoom out", "−", () => clamp(scale / STEP)),
      tool("Zoom in", "+", () => clamp(scale * STEP)),
      tool("Fit", "Fit", () => clamp(1))),
    viewport,
  ];
}
