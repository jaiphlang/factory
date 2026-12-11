// Safety and priority chips: scale-1 is the plain chip, scale-5 keeps that fill,
// scale-10 is .chip.bad, and steps 2-9 meet 4.5:1 text contrast in both themes.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
const chips = css.slice(css.indexOf("/* ---- chips"), css.indexOf(".dot {")).replace(/\/\*[\s\S]*?\*\//g, "");

const lin = (c) => (c <= 0.040449936 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const gam = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

function hexToOklab(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = lin(((n >> 16) & 255) / 255), g = lin(((n >> 8) & 255) / 255), b = lin((n & 255) / 255);
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  const l_ = Math.cbrt(l), m_ = Math.cbrt(m), s_ = Math.cbrt(s);
  return {
    L: 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
    a: 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    b: 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_,
  };
}

function oklchToOklab(L, C, H) {
  const h = (H * Math.PI) / 180;
  return { L, a: C * Math.cos(h), b: C * Math.sin(h) };
}

function oklabToOklch({ L, a, b }) {
  const C = Math.hypot(a, b);
  let H = (Math.atan2(b, a) * 180) / Math.PI;
  if (H < 0) H += 360;
  return { L, C, H };
}

function oklabToRgb({ L, a, b }) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ ** 3, m = m_ ** 3, s = s_ ** 3;
  const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
  const clamp = (x) => Math.min(1, Math.max(0, gam(x)));
  return { r: clamp(r), g: clamp(g), b: clamp(bl) };
}

function mixOklab(A, B, t) {
  return { L: A.L * t + B.L * (1 - t), a: A.a * t + B.a * (1 - t), b: A.b * t + B.b * (1 - t) };
}

function mixOklch(A, B, t) {
  const a = oklabToOklch(A), b = oklabToOklch(B);
  let d = a.H - b.H;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return oklchToOklab(a.L * t + b.L * (1 - t), a.C * t + b.C * (1 - t), (b.H + t * d + 360) % 360);
}

function contrast(fg, bg) {
  const lum = (c) => {
    const { r, g, b } = oklabToRgb(c);
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  };
  const L1 = lum(fg), L2 = lum(bg);
  return (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
}

function same(a, b) {
  return Math.abs(a.L - b.L) < 1e-9 && Math.abs(a.a - b.a) < 1e-9 && Math.abs(a.b - b.b) < 1e-9;
}

function tokens(block) {
  const out = {};
  for (const [, name, value] of block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) out[name] = value.trim();
  return out;
}

function themeVars(kind) {
  const root = tokens(css.match(/:root \{([^}]+)\}/)[1]);
  if (kind !== "dark") return root;
  return { ...root, ...tokens(css.match(/\[data-theme="dark"\] \{([^}]+)\}/)[1]) };
}

function rulesFor(selector) {
  const bodies = [];
  for (const [, sels, body] of chips.matchAll(/([^{]+)\{([^}]+)\}/g)) {
    if (sels.split(",").map((s) => s.trim()).includes(selector)) bodies.push(body);
  }
  return bodies;
}

function apply(vars, props, body) {
  for (const [, prop, value] of body.matchAll(/([a-z-]+):\s*([^;]+);/g)) {
    if (prop.startsWith("--")) vars[prop.slice(2)] = value.trim();
    else props[prop] = value.trim();
  }
}

function splitMix(inner) {
  let depth = 0, i = 0;
  for (; i < inner.length; i += 1) {
    if (inner[i] === "(") depth += 1;
    else if (inner[i] === ")") depth -= 1;
    else if (inner[i] === "," && depth === 0) break;
  }
  const head = inner.slice(0, i).trim();
  const second = inner.slice(i + 1).trim();
  const pct = head.match(/^([\s\S]+)\s+(var\(--[a-z-]+\)|[\d.]+%)$/);
  assert.ok(pct, `color-mix args: ${inner}`);
  return { first: pct[1].trim(), percent: pct[2], second };
}

function resolve(expr, vars) {
  const raw = String(expr).trim();
  if (raw.startsWith("var(--")) {
    // var(--name) or var(--name, fallback)
    const inner = raw.slice(6, -1);
    const comma = inner.indexOf(",");
    const name = comma < 0 ? inner : inner.slice(0, comma).trim();
    if (vars[name] !== undefined || comma < 0) return resolve(vars[name], vars);
    return resolve(inner.slice(comma + 1), vars);
  }
  const mix = raw.match(/^color-mix\(in (oklab|oklch),\s*([\s\S]*)\)$/);
  if (mix) {
    const { first, percent, second } = splitMix(mix[2]);
    const t = typeof resolve(percent, vars) === "number" ? resolve(percent, vars) : (() => { throw new Error(percent); })();
    const A = resolve(first, vars), B = resolve(second, vars);
    return mix[1] === "oklab" ? mixOklab(A, B, t) : mixOklch(A, B, t);
  }
  const hex = raw.match(/^#([0-9a-f]{6})$/i);
  if (hex) return hexToOklab(raw);
  const lch = raw.match(/^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)\s*\)$/);
  if (lch) return oklchToOklab(lch[2] ? Number(lch[1]) / 100 : Number(lch[1]), Number(lch[3]), Number(lch[4]));
  const pct = raw.match(/^([\d.]+)%$/);
  if (pct) return Number(pct[1]) / 100;
  throw new Error(`unparsed ${raw}`);
}

function paint(selectors, kind) {
  const vars = themeVars(kind);
  const props = {};
  for (const sel of selectors) for (const body of rulesFor(sel)) apply(vars, props, body);
  const border = props["border-color"] ?? props.border.replace(/^[\d.]+px solid /, "");
  return { color: resolve(props.color, vars), border: resolve(border, vars), background: resolve(props.background, vars) };
}

const scale = (n) => [".chip", `.chip.scaled.scale-${n}`];

test("scale-1 has no colour override, so it resolves to the plain chip", () => {
  assert.equal(rulesFor(".chip.scaled.scale-1").length, 0);
  assert.doesNotMatch(chips, /\.chip\.scaled\s*\{/);
  for (const kind of ["light", "dark"]) {
    const plain = paint([".chip"], kind);
    const step = paint(scale(1), kind);
    assert.ok(same(step.color, plain.color), `${kind} text`);
    assert.ok(same(step.border, plain.border), `${kind} border`);
    assert.ok(same(step.background, plain.background), `${kind} fill`);
  }
});

test("to step 5 only text and border strengthen on the plain fill; 6-10 drift to uchu red", () => {
  for (const kind of ["light", "dark"]) {
    const plain = paint([".chip"], kind);
    for (let step = 2; step <= 5; step += 1) {
      const chip = paint(scale(step), kind);
      assert.ok(same(chip.background, plain.background), `${kind} step ${step} keeps the plain fill`);
      assert.equal(same(chip.color, plain.color), false, `${kind} step ${step} text strengthens`);
    }
  }
  for (const re of [/:root \{([\s\S]*?)\n\}/, /\[data-theme="dark"\] \{([\s\S]*?)\n\}/]) {
    const block = css.match(re)[1];
    for (let step = 6; step <= 10; step += 1) assert.match(block, new RegExp(`--chip-ink-${step}: [^;]*var\\(--uchu-red-\\d\\)`), `step ${step} mixes uchu red`);
  }
});

test("scale-10 shares .chip.bad and resolves to the same three colours", () => {
  const badRule = rulesFor(".chip.bad");
  const topRule = rulesFor(".chip.scaled.scale-10");
  assert.ok(badRule.length && topRule.some((body) => badRule.includes(body)));
  for (const kind of ["light", "dark"]) {
    const bad = paint([".chip", ".chip.bad", ".bad"], kind);
    const top = paint(scale(10), kind);
    assert.ok(same(top.color, bad.color), `${kind} text`);
    assert.ok(same(top.border, bad.border), `${kind} border`);
    assert.ok(same(top.background, bad.background), `${kind} fill`);
  }
});

test("steps 2-9 meet 4.5:1 text contrast on their own fill in both themes", () => {
  for (const kind of ["light", "dark"]) {
    for (let step = 2; step <= 9; step += 1) {
      const { color, background } = paint(scale(step), kind);
      const ratio = contrast(color, background);
      assert.ok(ratio >= 4.5, `${kind} scale-${step} is ${ratio.toFixed(3)}:1`);
    }
  }
});
