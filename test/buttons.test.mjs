// Button colours (docs/visual-guide.md, locked): each coloured button reads
// only its own --btn-* tokens, defined in both theme blocks, and a message
// box takes its send button's border colour.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
const KINDS = ["go", "approve", "triage", "plan", "review", "dark", "ship"];
const PARTS = ["bg", "line", "ink", "hover-bg", "hover-line"];

test("every button kind has its tokens in both theme blocks", () => {
  for (const block of [css.match(/:root \{([\s\S]*?)\n\}/)[1], css.match(/\[data-theme="dark"\] \{([\s\S]*?)\n\}/)[1]]) {
    for (const kind of KINDS) for (const part of PARTS) assert.match(block, new RegExp(`--btn-${kind}-${part}: [^;]+;`), `--btn-${kind}-${part}`);
  }
});

test("the approvals are green-6 with a green-7 border; Ship keeps its slate blue", () => {
  const light = css.match(/:root \{([\s\S]*?)\n\}/)[1];
  assert.match(light, /--btn-approve-bg: var\(--uchu-green-6\);/);
  assert.match(light, /--btn-approve-line: var\(--uchu-green-7\);/);
  assert.match(light, /--btn-ship-bg: var\(--ship-bg\);/);
  assert.match(light, /--ship-bg: #3a4655;/);
});

test("button colour rules read only --btn-* tokens", () => {
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector]) => /button\.btn-(go|approve|triage|plan|review|dark|ship)\b/.test(selector));
  assert.ok(rules.length >= 8);
  for (const [, selector, body] of rules) {
    for (const [, prop, value] of body.matchAll(/([a-z-]+):\s*([^;]+);/g)) {
      if (!/^(--btn-|color$|background$|border-color$)/.test(prop)) continue;
      const reads = [...value.matchAll(/var\(--([a-z0-9-]+)/g)].map((m) => m[1]);
      assert.ok(reads.every((name) => name.startsWith("btn-")), `${selector.trim()} { ${prop}: ${value} }`);
    }
  }
});

test("message edges colour only their own textarea, from the matching button's border", () => {
  for (const name of ["triage", "plan", "review", "approve"]) {
    assert.match(css, new RegExp(`textarea\\.edge-${name} \\{ border-color: var\\(--btn-${name}-line\\); \\}`));
  }
});
