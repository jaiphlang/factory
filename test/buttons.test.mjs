// Button colours: each primary button reads only its own --btn-* tokens, and
// every bg/ink pair reaches 4.5:1 in both themes.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { contrast, resolve, themeVars } from "./oklch.mjs";

const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
const NAMES = ["triage", "plan", "review", "ship", "go"];

test("every button bg/ink pair is at least 4.5:1 in both themes", () => {
  for (const kind of ["light", "dark"]) {
    const vars = themeVars(css, kind);
    for (const name of NAMES) {
      assert.ok(vars[`btn-${name}-bg`] && vars[`btn-${name}-ink`], `${kind} ${name} tokens`);
      const ratio = contrast(resolve(`var(--btn-${name}-ink)`, vars), resolve(`var(--btn-${name}-bg)`, vars));
      assert.ok(ratio >= 4.5, `${kind} ${name} is ${ratio.toFixed(2)}:1`);
    }
  }
});

test("the button tokens are defined in both theme blocks, from uchu only", () => {
  for (const block of [css.match(/:root \{([^}]+)\}/)[1], css.match(/\[data-theme="dark"\] \{([^}]+)\}/)[1]]) {
    for (const name of NAMES) for (const part of ["bg", "ink"]) {
      const value = block.match(new RegExp(`--btn-${name}-${part}:\\s*([^;]+);`))?.[1];
      assert.ok(value, `--btn-${name}-${part}`);
      assert.match(value, /^(var\(--uchu-[a-z]+-\d\)|color-mix\(in oklch, var\(--uchu-[a-z]+-\d\) \d+%, var\(--uchu-[a-z]+-\d\)\))$/);
    }
  }
});

test("Ship keeps yin-8 and yellow takes dark ink", () => {
  const vars = themeVars(css, "light");
  assert.equal(vars["btn-ship-bg"], "var(--uchu-yin-8)");
  assert.equal(vars["btn-review-ink"], "var(--uchu-yin-9)");
});

test("button colour rules read only --btn-* tokens", () => {
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector]) => /button\.btn-(triage|plan|review|ship|go)\b/.test(selector));
  assert.ok(rules.length >= 6);
  for (const [, selector, body] of rules) {
    for (const [, prop, value] of body.matchAll(/([a-z-]+):\s*([^;]+);/g)) {
      if (!/^(--btn-|color$|background$|border-color$)/.test(prop)) continue;
      const reads = [...value.matchAll(/var\(--([a-z0-9-]+)/g)].map((m) => m[1]);
      assert.ok(reads.every((name) => name.startsWith("btn-")), `${selector.trim()} { ${prop}: ${value} }`);
    }
  }
});

test("message edges colour only their own textarea, from the matching button token", () => {
  for (const name of ["triage", "plan", "review", "ship"]) {
    assert.match(css, new RegExp(`textarea\\.edge-${name} \\{ border-color: var\\(--btn-${name}-bg\\); \\}`));
  }
});
