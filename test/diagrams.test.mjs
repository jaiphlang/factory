// Mermaid diagrams in rendered text: which blocks become diagrams, when the
// vendored library loads, what Mermaid is allowed to do, how agent text in a
// label stays inert, and the fallback when a diagram does not parse. On a
// fake DOM and a fake Mermaid (there is no browser in the suite), plus the
// real static server for the vendored file.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";

class FakeNode {}
class Text extends FakeNode {
  constructor(text) { super(); this.text = text; }
  get textContent() { return this.text; }
}
const created = [];
class Element extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.children = []; this.attrs = {}; this.className = ""; this.style = {}; this.listeners = {}; created.push(this); }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  set innerHTML(_html) { throw new Error("nothing may be parsed as HTML"); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  getAttribute(key) { return this.attrs[key] ?? null; }
  addEventListener(type, listener) { this.listeners[type] = listener; }
  all(tag) { return this.children.flatMap((child) => (child instanceof Element ? [...(child.tag === tag ? [child] : []), ...child.all(tag)] : [])); }
}
globalThis.Node = FakeNode;
const head = new Element("head");
const html = new Element("html");
globalThis.document = { head, documentElement: html, createElement: (tag) => new Element(tag), createTextNode: (text) => new Text(text) };

const { prose } = await import("../web/lib/format.js");

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const scripts = () => head.all("script");
const FLOW = "flowchart TD\n  A[Triage] --> B[Plan]";

// A stand-in for the vendored library: records its configuration and
// renders, refuses sources that contain "oops", and echoes the source (labels
// and all) into the SVG as Mermaid would if a label slipped through.
const fake = {
  configs: [],
  renders: 0,
  initialize(config) { this.configs.push(config); },
  async parse(source) {
    if (source.includes("oops")) throw new Error("Parse error on line 2:\nflowchart TD oops\n-------------^\nExpecting 'SEMI', got 'NODE_STRING'");
    return { diagramType: "flowchart-v2" };
  },
  async render(id, source) {
    this.renders += 1;
    return { svg: `<svg id="${id}" width="100%" xmlns="http://www.w3.org/2000/svg" viewBox="-8 -8 210.5 120" aria-roledescription="flowchart-v2" role="graphics-document document"><g><text>${source}</text></g></svg>` };
  },
};

test("a page without a mermaid block does not load the library, and other code blocks stay code", () => {
  const root = prose("Run it:\n```js\nnpm test\n```\n```\nplain\n```\nDone.");
  assert.deepEqual(root.all("pre").map((pre) => pre.textContent), ["npm test", "plain"]);
  assert.equal(root.all("figure").length, 0);
  assert.equal(scripts().length, 0);
});

test("a mermaid block loads the vendored library on demand, and retries after a failed load", async () => {
  const root = prose(`Before.\n\`\`\`mermaid\n${FLOW}\n\`\`\`\nAfter.`);
  const [figure] = root.all("figure");
  assert.equal(figure.className, "diagram");
  assert.equal(figure.all("pre")[0].textContent, FLOW, "the source shows until the diagram is drawn");
  assert.deepEqual(root.all("p").map((p) => p.textContent), ["Before.", "After."]);
  await settle();
  assert.deepEqual(scripts().map((script) => script.attrs.src), ["/vendor/mermaid.min.js"]);
  assert.ok(!scripts()[0].attrs.src.startsWith("http"), "no CDN");

  scripts()[0].listeners.error();
  await settle();
  assert.equal(figure.all("pre")[0].textContent, FLOW);
  assert.equal(figure.all("div")[0].textContent, "Diagram not drawn: the diagram renderer did not load");
  assert.equal(figure.all("div")[0].className, "field-error");

  head.children = [];
  prose(`\`\`\`mermaid\n${FLOW}\n\`\`\``);
  await settle();
  assert.equal(scripts().length, 1, "a failed load is not remembered");
  globalThis.mermaid = fake;
  scripts()[0].listeners.load();
});

test("a mermaid block is drawn as an image at its own size, at the strict security level", async () => {
  const BUILD = `${FLOW}\n  B --> C[Build]`;
  const before = fake.renders;
  const root = prose(`Intro\n\`\`\`Mermaid \n${BUILD}\n\`\`\``);
  await settle();
  await settle();
  const [image] = root.all("img");
  assert.equal(image.className, "diagram-image");
  assert.match(image.attrs.src, /^data:image\/svg\+xml;charset=utf-8,%3Csvg/);
  assert.deepEqual([image.attrs.width, image.attrs.height, image.attrs.alt], ["211", "120", "flowchart diagram"]);
  assert.equal(root.all("details")[0].all("pre")[0].textContent, BUILD, "the source is one click away");
  assert.equal(fake.renders, before + 1);

  const config = fake.configs.at(-1);
  assert.equal(config.securityLevel, "strict");
  assert.equal(config.htmlLabels, false);
  assert.equal(config.flowchart.htmlLabels, false);
  assert.equal(config.theme, "default");
  for (const key of ["securityLevel", "htmlLabels", "flowchart", "dompurifyConfig", "theme", "themeCSS"]) {
    assert.ok(config.secure.includes(key), `a diagram's own directive cannot change ${key}`);
  }

  // A redraw shows it at once; the dark theme draws it again in dark.
  const again = prose(`\`\`\`mermaid\n${BUILD}\n\`\`\``);
  assert.equal(again.all("img").length, 1);
  assert.equal(fake.renders, before + 1);
  html.setAttribute("data-theme", "dark");
  const dark = prose(`\`\`\`mermaid\n${BUILD}\n\`\`\``);
  await settle();
  await settle();
  assert.equal(fake.configs.at(-1).theme, "dark");
  assert.equal(dark.all("img").length, 1);
  html.attrs = {};
});

test("script or HTML in a label is never run or parsed into the page", async () => {
  const hostile = 'flowchart TD\n  A["<img src=x onerror=alert(1)>"] --> B["<script>alert(2)</script>"]\n  click A call alert()';
  const start = created.length;
  const root = prose(`\`\`\`mermaid\n${hostile}\n\`\`\``);
  assert.equal(root.all("pre")[0].textContent, hostile, "the source is text while it loads");
  await settle();
  await settle();
  const made = new Set(created.slice(start).map((node) => node.tag));
  assert.deepEqual([...made].sort(), ["button", "details", "div", "figure", "img", "pre", "summary"], "only the prose and the diagram's own elements are built");
  const images = root.all("img");
  assert.equal(images.length, 1);
  assert.equal(images[0].className, "diagram-image");
  assert.deepEqual(Object.keys(images[0].listeners), ["error"], "no handler from the label");
  assert.match(images[0].attrs.src, /^data:image\/svg\+xml;charset=utf-8,[^<>"]*$/, "the SVG is only an encoded image source");
});

test("a diagram that does not parse shows its source as code with a short error", async () => {
  const broken = "flowchart TD oops";
  const root = prose(`Plan:\n\`\`\`mermaid\n${broken}\n\`\`\`\n- next`);
  await settle();
  await settle();
  const [figure] = root.all("figure");
  assert.equal(figure.all("img").length, 0);
  assert.equal(figure.all("button").length, 0, "the toolbar shows only when the diagram drew");
  assert.equal(figure.all("pre")[0].textContent, broken);
  assert.equal(figure.all("div")[0].textContent, "Diagram not drawn: Parse error on line 2");
  assert.deepEqual(root.all("li").map((li) => li.textContent), ["next"], "the rest of the text still renders");
});

const scaleOf = (node) => Number(/scale\(([\d.]+)\)/.exec(node.style?.transform ?? "")?.[1] ?? 1);
const pan = (viewport, from, to) => {
  viewport.listeners.pointerdown({ button: 0, clientX: from.x, clientY: from.y, preventDefault() {} });
  viewport.listeners.pointermove({ clientX: to.x, clientY: to.y, preventDefault() {} });
  viewport.listeners.pointerup?.({ preventDefault() {} });
};

test("a drawn diagram zooms, fits and pans, and ignores a drag at fit size", async () => {
  const root = prose(`\`\`\`mermaid\n${FLOW}\n\`\`\``);
  await settle();
  await settle();
  const [figure] = root.all("figure");
  const buttons = figure.all("button");
  assert.deepEqual(buttons.map((button) => [button.attrs["aria-label"], button.attrs.title, button.tag]), [
    ["Zoom out", "Zoom out", "button"],
    ["Zoom in", "Zoom in", "button"],
    ["Fit", "Fit", "button"],
  ]);
  const [image] = figure.all("img");
  const viewport = figure.children.find((node) => String(node.className).includes("diagram-viewport"));
  assert.equal(scaleOf(image), 1);

  buttons[1].listeners.click();
  const zoomed = scaleOf(image);
  assert.ok(zoomed > 1, "zoom in enlarges the image");
  buttons[1].listeners.click();
  const closer = scaleOf(image);
  assert.ok(closer > zoomed, "a second zoom in enlarges further");
  buttons[0].listeners.click();
  assert.ok(scaleOf(image) < closer, "zoom out shrinks the image");

  pan(viewport, { x: 10, y: 10 }, { x: 40, y: 25 });
  assert.match(image.style.transform, /translate\(30px, 15px\)/);

  buttons[2].listeners.click();
  assert.equal(scaleOf(image), 1);
  assert.equal(image.style.transform, "");
  pan(viewport, { x: 10, y: 10 }, { x: 40, y: 25 });
  assert.equal(image.style.transform, "", "a drag at fit size does not pan");

  let prevented = false;
  viewport.listeners.wheel({ ctrlKey: true, deltaY: -1, preventDefault() { prevented = true; } });
  assert.ok(scaleOf(image) > 1);
  assert.equal(prevented, true);
  const afterWheel = image.style.transform;
  viewport.listeners.wheel({ deltaY: -1, preventDefault() { throw new Error("plain wheel must still scroll the page"); } });
  assert.equal(image.style.transform, afterWheel);
});

test("the diagram box grows with zoom and never drops below its original height", async () => {
  const root = prose(`\`\`\`mermaid\n${FLOW}\n\`\`\``);
  await settle();
  await settle();
  const [figure] = root.all("figure");
  const [out, zoomIn, fit] = figure.all("button");
  const viewport = figure.children.find((node) => String(node.className).includes("diagram-viewport"));
  viewport.offsetHeight = 200;
  const height = () => parseFloat(viewport.style.height);
  zoomIn.listeners.click();
  const first = height();
  assert.equal(first, 250);
  zoomIn.listeners.click();
  assert.ok(height() > first, "zoom in grows the box");
  out.listeners.click();
  assert.equal(height(), first, "zoom out shrinks it");
  out.listeners.click();
  assert.equal(viewport.style.height, "", "back at fit size the box has its original height");
  out.listeners.click();
  assert.equal(viewport.style.height, "200px", "zoomed out it stays at the original height");
  fit.listeners.click();
  assert.equal(viewport.style.height, "");
});

test("plans, questions and the conversation (where triage summaries go) are drawn with prose", () => {
  const issue = readFileSync(new URL("../web/views/issue.js", import.meta.url), "utf8");
  const timeline = readFileSync(new URL("../web/views/timeline.js", import.meta.url), "utf8");
  assert.match(issue, /question\.render\(issue\.question\)/);
  assert.match(issue, /prose\(issue\.plan\)/);
  assert.match(timeline, /prose\(entry\.text\)/);
});

test("the control plane serves the vendored, pinned library, and the page allows no other script origin", async () => {
  const { createHandler } = await import("../server/http/index.mjs");
  const webDir = new URL("../web", import.meta.url).pathname;
  const mermaid = `${webDir}/vendor/mermaid.min.js`;
  const vendor = readFileSync(new URL("../bin/vendor-mermaid", import.meta.url), "utf8");
  const pinned = /const SHA256 = "([0-9a-f]{64})"/.exec(vendor)[1];
  assert.equal(createHash("sha256").update(readFileSync(mermaid)).digest("hex"), pinned, "web/vendor matches bin/vendor-mermaid");
  assert.match(readFileSync(`${webDir}/vendor/mermaid.LICENSE`, "utf8"), /MIT License/);

  const config = { host: "127.0.0.1", port: 0, publicHosts: [], token: "" };
  const server = createServer(createHandler({ config }, { webDir, mermaid }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  config.port = server.address().port;
  try {
    const script = await fetch(`http://127.0.0.1:${config.port}/vendor/mermaid.min.js`);
    assert.equal(script.status, 200);
    assert.match(script.headers.get("content-type"), /^text\/javascript/);
    await script.arrayBuffer();
    const page = await fetch(`http://127.0.0.1:${config.port}/`);
    await page.text();
    const csp = page.headers.get("content-security-policy");
    assert.match(csp, /script-src 'self';/);
    assert.doesNotMatch(csp, /https?:/);
  } finally {
    server.close();
  }
});
