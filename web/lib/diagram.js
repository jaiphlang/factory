// Mermaid diagrams: the one loader for the vendored library, and ```mermaid
// blocks in rendered text. The library is a static file the control plane
// serves, loaded the first time a page needs it. Text from agents is
// untrusted, so its diagrams render at Mermaid's strict security level with
// plain SVG labels, and the SVG is shown as an image: an <img> never runs
// scripts or handlers and loads nothing, and the SVG is never parsed into the
// page. See docs/diagrams.md.

import { zoomable } from "./diagram-zoom.js";
import { h } from "./dom.js";

export const MERMAID_SRC = "/vendor/mermaid.min.js";

// Settings a diagram's own %%{init}%% directive or front matter may not change.
const LOCKED = [
  "secure", "securityLevel", "startOnLoad", "maxTextSize", "maxEdges", "suppressErrorRendering",
  "htmlLabels", "flowchart", "dompurifyConfig", "theme", "themeVariables", "themeCSS", "fontFamily",
];

// Mermaid's configuration for a diagram from text, in the page's theme.
export function diagramConfig(theme) {
  return {
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    theme: theme === "dark" ? "dark" : "default",
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    secure: LOCKED,
  };
}

class LoadError extends Error {}

let library = null;
function loadMermaid() {
  library ??= new Promise((resolve, reject) => {
    document.head.append(h("script", {
      src: MERMAID_SRC,
      onload: () => resolve(globalThis.mermaid),
      onerror: () => {
        library = null;
        reject(new LoadError("the diagram renderer did not load"));
      },
    }));
  });
  return library;
}

// One render at a time, because each one sets Mermaid's whole configuration
// first. Resolves to the SVG text; rejects when the source does not parse.
let queue = Promise.resolve();
let serial = 0;
export function renderSvg(source, config) {
  const run = queue.then(async () => {
    const mermaid = await loadMermaid();
    mermaid.initialize({ ...config, startOnLoad: false, securityLevel: "strict" });
    await mermaid.parse(source);
    serial += 1;
    return (await mermaid.render(`diagram-${serial}`, source)).svg;
  });
  queue = run.catch(() => {});
  return run;
}

// The opening line of a fenced block that holds a diagram.
export function isMermaidFence(line) {
  return /^```\s*mermaid\s*$/i.test(String(line).trim());
}

function pageTheme() {
  return document.documentElement?.getAttribute?.("data-theme") === "dark" ? "dark" : "light";
}

function shortError(error) {
  const line = String(error?.message ?? error ?? "").split("\n")[0].replace(/[\s:.]+$/, "");
  if (!line) return "Mermaid could not read it";
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

// The SVG as an image at its viewBox size; null if it is not an SVG.
export function svgImage(svg, onerror) {
  const root = /<svg\b[^>]*>/.exec(svg)?.[0];
  if (!root) return null;
  const box = /\sviewBox="\s*-?[\d.]+[\s,]+-?[\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*"/.exec(root);
  const kind = /\saria-roledescription="([\w-]+)"/.exec(root)?.[1]?.replace(/-v\d+$/, "");
  return h("img", {
    class: "diagram-image",
    src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
    alt: kind ? `${kind} diagram` : "diagram",
    width: box ? Math.ceil(Number(box[1])) : null,
    height: box ? Math.ceil(Number(box[2])) : null,
    onerror,
  });
}

// Drawn diagrams by theme and source, so a redraw shows them at once.
const drawn = new Map();
const KEEP = 64;

function show(figure, source, result) {
  const failed = (message) => figure.replaceChildren(h("pre", {}, source), h("div", { class: "field-error" }, `Diagram not drawn: ${message}`));
  const image = result.svg ? svgImage(result.svg, () => failed("the picture did not load")) : null;
  if (image) figure.replaceChildren(...zoomable(image), h("details", {}, h("summary", {}, "Source"), h("pre", {}, source)));
  else failed(result.error ?? "Mermaid returned no picture");
  return figure;
}

// A ```mermaid block. It shows the source until the diagram is drawn, and
// keeps it with a short error when the source does not parse.
export function diagram(source) {
  const theme = pageTheme();
  const key = `${theme}\n${source}`;
  const figure = h("figure", { class: "diagram" });
  if (drawn.has(key)) return show(figure, source, drawn.get(key));
  figure.append(h("pre", {}, source));
  renderSvg(source, diagramConfig(theme)).then(
    (svg) => ({ svg }),
    (error) => ({ error: shortError(error), retry: error instanceof LoadError }),
  ).then((result) => {
    if (!result.retry) {
      drawn.delete(key);
      drawn.set(key, result);
      if (drawn.size > KEEP) drawn.delete(drawn.keys().next().value);
    }
    show(figure, source, result);
  });
  return figure;
}
