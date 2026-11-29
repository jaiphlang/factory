// The UI's colours are the uchu palette only; each phase has its own hue.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

class Node {}
globalThis.Node = Node;
globalThis.document = {
  createTextNode: (text) => Object.assign(new Node(), { text }),
  createElement: (tag) => Object.assign(new Node(), { tag, className: "", children: [], setAttribute() {}, addEventListener() {}, append(...nodes) { this.children.push(...nodes); } }),
};

const { PHASE_TAGS, phaseChip } = await import("../web/lib/format.js");

const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
const without = css.replace(/\/\*[\s\S]*?\*\//g, "");

test("the stylesheet has no hex or rgb colour literal, and oklch only in the uchu definitions", () => {
  const values = [...without.matchAll(/[\w-]+\s*:\s*([^;{}]*)[;}]/g)].map((m) => m[1]).join("\n");
  assert.doesNotMatch(values, /#[0-9a-fA-F]{3,8}\b/, "hex literal");
  assert.match([..."a { color: #fff; }\n.b { color: red; }".matchAll(/[\w-]+\s*:\s*([^;{}]*)[;}]/g)].map((m) => m[1]).join(" "), /#fff/, "scanner sees a hex in an earlier rule");
  assert.doesNotMatch(without, /\brgba?\(|\bhsla?\(/, "rgb or hsl literal");
  for (const line of without.split("\n")) {
    if (/oklch\(\s*[\d.]/.test(line)) assert.match(line, /^\s*--uchu-[a-z]+-[1-9]: oklch\([\d. ]+\);$/, `non-uchu colour: ${line.trim()}`);
  }
});

test("the uchu definitions cover every hue the UI uses", () => {
  for (const hue of ["gray", "red", "pink", "purple", "blue", "green", "yellow", "orange", "yin"]) {
    for (let step = 1; step <= 9; step++) assert.match(css, new RegExp(`--uchu-${hue}-${step}: oklch\\(`));
  }
});

const PHASE_HUE = { triage: "pink", plan: "purple", build: "blue", review: "yellow", integrate: "orange", done: "green" };

test("each phase maps to its uchu hue in light and dark", () => {
  const light = css.match(/:root \{([\s\S]*?)\n\}/)[1];
  const dark = css.match(/\[data-theme="dark"\] \{([\s\S]*?)\n\}/)[1];
  for (const [phase, hue] of Object.entries(PHASE_HUE)) {
    for (const block of [light, dark]) assert.match(block, new RegExp(`--phase-${phase}: var\\(--uchu-${hue}-\\d\\);`), phase);
    assert.match(css, new RegExp(`\\.phase-${phase} \\{ --hue: var\\(--phase-${phase}\\); --hue-soft: var\\(--[a-z]+-soft\\); \\}`));
  }
  for (const phase of ["triage", "plan", "build", "review", "integrate"]) {
    assert.match(css, new RegExp(`\\.station\\.${phase} \\{ --hue: var\\(--phase-${phase}\\); \\}`));
  }
  assert.match(css, /\.station\.done \.lamp \{\s*--hue: var\(--phase-done\);/);
});

test("phase tags carry the phase class; other tags are grey", () => {
  assert.deepEqual(PHASE_TAGS, Object.keys(PHASE_HUE));
  for (const phase of PHASE_TAGS) assert.equal(phaseChip(phase, true).className, `chip phase phase-${phase}`);
  assert.equal(phaseChip("sync", true).className.trim(), "chip");
  assert.equal(phaseChip("running").className.trim(), "chip");
});

test("the strongest risk level is the uchu red", () => {
  assert.match(css, /--red: var\(--uchu-red-\d\);/);
  assert.match(css, /\.bad,\s*\.chip\.risk\.scale-10 \{ --hue: var\(--red\); --hue-soft: var\(--red-soft\); \}/);
});

test("tinted chips fill with the light uchu step of their hue", () => {
  const light = css.match(/:root \{([\s\S]*?)\n\}/)[1];
  assert.match(light, /--green-soft: var\(--uchu-green-2\);/);
  for (const [phase, hue] of Object.entries({ triage: "pink", plan: "purple", build: "blue", review: "yellow", integrate: "amber", done: "green" })) {
    assert.match(css, new RegExp(`\\.phase-${phase} \\{[^}]*--hue-soft: var\\(--${hue}-soft\\);`), phase);
  }
  assert.match(css, /background: var\(--hue-soft, /);
});
