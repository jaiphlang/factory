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
  const values = [...without.matchAll(/([\w-]+)\s*:\s*([^;{}]*)[;}]/g)].filter((m) => !m[1].startsWith("--diff-") && !m[1].startsWith("--ship-") && m[1] !== "--surface").map((m) => m[2]).join("\n");
  assert.doesNotMatch(values, /#[0-9a-fA-F]{3,8}\b/, "hex literal");
  assert.match([..."a { color: #fff; }\n.b { color: red; }".matchAll(/[\w-]+\s*:\s*([^;{}]*)[;}]/g)].map((m) => m[1]).join(" "), /#fff/, "scanner sees a hex in an earlier rule");
  assert.doesNotMatch(without, /\brgba?\(|\bhsla?\(/, "rgb or hsl literal");
  for (const line of without.split("\n")) {
    if (/oklch\(\s*[\d.]/.test(line) && !/^\s*--diff-[a-z]+: /.test(line)) assert.match(line, /^\s*--uchu-[a-z]+-[1-9]: oklch\([\d. ]+\);$/, `non-uchu colour: ${line.trim()}`);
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
    assert.match(css, new RegExp(`\\.phase-${phase} \\{ --hue: var\\(--phase-${phase}\\); \\}`));
  }
  for (const phase of ["triage", "plan", "build", "review", "integrate"]) {
    assert.match(css, new RegExp(`\\.station\\.${phase} \\{ --hue: var\\(--phase-${phase}\\); \\}`));
  }
  // Done takes its colour only while it holds issues; empty it is grey like every phase.
  assert.match(css, /\.station\.done \{ --hue: var\(--phase-done\); \}/);
});

test("phase tags carry the phase class; other tags are grey", () => {
  assert.deepEqual(PHASE_TAGS, Object.keys(PHASE_HUE));
  for (const phase of PHASE_TAGS) assert.equal(phaseChip(phase, true).className, `chip phase phase-${phase}`);
  assert.equal(phaseChip("sync", true).className.trim(), "chip");
  assert.equal(phaseChip("running").className.trim(), "chip");
});

test("the strongest attention step is the uchu red", () => {
  assert.match(css, /--red: var\(--uchu-red-\d\);/);
  assert.match(css, /\.chip\.bad,\s*\.chip\.scaled\.scale-10 \{ background: var\(--chip-bg-10\); color: var\(--chip-ink-10\); border-color: var\(--chip-line-10\); \}/);
  assert.match(css.match(/:root \{([\s\S]*?)\n\}/)[1], /--chip-ink-10: var\(--uchu-red-\d\);/);
});

test("chip colours come only from their own tokens, defined per theme", () => {
  const section = without.slice(without.indexOf(".chip {"), without.indexOf(".dot {"));
  for (const [, sel, body] of section.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    if (!/\.chip\b/.test(sel) || /::before/.test(sel)) continue;
    for (const [, prop, value] of body.matchAll(/(?:^|;|\s)(background|color|border-color|border)\s*:\s*([^;]+);/g)) {
      const vars = [...value.matchAll(/var\(--([a-z0-9-]+)\)/g)].map((m) => m[1]);
      if (!vars.length) continue;
      assert.ok(vars.every((name) => /^(chip|phase|ship|uchu)-/.test(name)), `${sel.trim()} ${prop} reads ${value.trim()}`);
    }
  }
});

const DIFF_LIGHT = { green: "oklch(52% 0.15 150)", red: "oklch(53% 0.2 27)", blue: "oklch(55% 0.17 258)", amber: "oklch(58% 0.15 65)", purple: "oklch(52% 0.19 300)", faint: "#979ea8", surface: "#f5f6f7" };
const DIFF_DARK = { green: "oklch(72% 0.16 150)", red: "oklch(70% 0.17 27)", blue: "oklch(72% 0.14 258)", amber: "oklch(78% 0.14 75)", purple: "oklch(74% 0.14 300)", faint: "#697482", surface: "#242a32" };

test("the --diff-* tokens hold the standard diff colours in both themes", () => {
  const light = css.match(/:root \{([\s\S]*?)\n\}/)[1];
  const dark = css.match(/\[data-theme="dark"\] \{([\s\S]*?)\n\}/)[1];
  for (const [block, values] of [[light, DIFF_LIGHT], [dark, DIFF_DARK]]) {
    for (const [name, value] of Object.entries(values)) assert.ok(block.includes(`  --diff-${name}: ${value};\n`), `--diff-${name}`);
  }
});

test(".diff-body add, del, hunk and tok-* use only --diff-* colour tokens", () => {
  const rules = [...without.matchAll(/\.diff-body \.(add|del|hunk|tok-[a-z]+)\s*\{([^}]*)\}/g)];
  assert.deepEqual(rules.map((m) => m[1]), ["add", "del", "hunk", "tok-kw", "tok-str", "tok-num", "tok-com"]);
  for (const [, name, body] of rules) {
    const refs = [...body.matchAll(/var\(--([a-z-]+)\)/g)].map((m) => m[1]).filter((v) => v !== "tint");
    assert.ok(refs.length > 0, name);
    for (const ref of refs) assert.match(ref, /^diff-/, `${name} uses --${ref}`);
  }
});
