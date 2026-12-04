// Mermaid graphs of a def, with run status painted on.

import { NotCached, api } from "./api.js";
import { renderSvg } from "./diagram.js";
import { emptyState, h } from "./dom.js";
import { ui, view } from "./state.js";

// Matches graph nodes to run steps by kind and name, then appends Mermaid
// class statements. Names are compared by their last segment because the
// graph qualifies them with import aliases and the journal may not.
function paintGraph(source, steps) {
  if (!steps?.length) return source;
  const rank = { ok: 1, run: 2, bad: 3 };
  const seen = new Map();
  for (const step of steps) {
    const key = `${step.kind}:${step.name.split(".").pop()}`;
    const tone = step.status === null ? "run" : step.status === 0 ? "ok" : "bad";
    if ((rank[tone] ?? 0) > (rank[seen.get(key)] ?? 0)) seen.set(key, tone);
  }
  const marks = { ok: [], run: [], bad: [] };
  for (const line of source.split("\n")) {
    const node = /^\s*(n\d+)[[({]/.exec(line);
    const call = /<b>(def|script)<\/b> ([\w.]+)\(/.exec(line);
    if (node && call) {
      const tone = seen.get(`${call[1]}:${call[2].split(".").pop()}`);
      if (tone) marks[tone].push(node[1]);
    }
  }
  const extra = [
    "  classDef stOk stroke:#2c7a4b,stroke-width:3px",
    "  classDef stRun stroke:#2557c4,stroke-width:4px,stroke-dasharray:6 3",
    "  classDef stBad stroke:#b42318,stroke-width:4px,fill:#fde2e0",
    marks.ok.length ? `  class ${marks.ok.join(",")} stOk` : "",
    marks.run.length ? `  class ${marks.run.join(",")} stRun` : "",
    marks.bad.length ? `  class ${marks.bad.join(",")} stBad` : "",
  ];
  return `${source.trimEnd()}\n${extra.filter(Boolean).join("\n")}\n`;
}

export async function drawGraph(holder, query, steps) {
  try {
    const { mermaid: source, depth } = await api(`/graph?${new URLSearchParams(query)}`);
    // An older jaiph draws the whole graph and has no depth option.
    if (depth === false) for (const control of view.querySelectorAll(".depth-control")) control.hidden = true;
    const svg = await renderSvg(paintGraph(source, steps), { theme: "default", flowchart: { useMaxWidth: false } });
    holder.innerHTML = svg; // Mermaid output in strict mode; the source is our own .jh files.
    applyZoom(holder);
  } catch (error) {
    // A draw from the cache met a graph it does not hold yet; the network draw follows.
    if (error instanceof NotCached) throw error;
    holder.replaceChildren(emptyState(error.message));
  }
}

// Graphs open at their natural size, or fitted to the panel when they are
// wider than it. The zoom buttons scale from there.
function applyZoom(holder) {
  const svg = holder.querySelector("svg");
  if (!svg) return;
  const natural = svg.viewBox.baseVal.width || svg.getBoundingClientRect().width;
  const room = holder.clientWidth - 26;
  svg.removeAttribute("height");
  svg.removeAttribute("style");
  svg.setAttribute("width", Math.round(Math.min(natural, room) * ui.zoom));
}

export function zoomButtons() {
  const step = (factor) => () => {
    ui.zoom = factor === 0 ? 1 : Math.min(8, Math.max(0.4, ui.zoom * factor));
    for (const holder of view.querySelectorAll(".graph")) applyZoom(holder);
  };
  return h("span", { class: "zoom" },
    h("button", { class: "small", "aria-label": "Zoom out", onclick: step(1 / 1.35) }, "−"),
    h("button", { class: "small", "aria-label": "Zoom in", onclick: step(1.35) }, "+"),
    h("button", { class: "small", onclick: step(0) }, "Fit"));
}

export function graphLegend(withStatus) {
  const swatch = (fill, stroke, label) => h("span", {}, h("i", { style: `background:${fill};border-color:${stroke}` }), label);
  return h("div", { class: "legend" },
    swatch("#dce7fb", "#3563c9", "def"), swatch("#e2f1e7", "#3a8657", "script"), swatch("#eee2fd", "#7646d6", "prompt (agent)"),
    withStatus ? [swatch("transparent", "#2c7a4b", "ran"), swatch("transparent", "#2557c4", "running"), swatch("#fde2e0", "#b42318", "failed")] : null);
}
