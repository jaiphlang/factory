// The page background gradient: styles, the pre-paint script, the Settings
// panel and the validator.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { KEY, KEY_DARK, resetBackground, saveBackground, savedBackground, validBackground } from "../web/lib/background.js";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const stored = {};
globalThis.localStorage = {
  getItem: (key) => (key in stored ? stored[key] : null),
  setItem: (key, value) => { stored[key] = String(value); },
  removeItem: (key) => { delete stored[key]; },
};
globalThis.document = {
  documentElement: {
    getAttribute: () => null,
    style: { setProperty() {}, removeProperty() {} },
  },
};

test("styles define the gradient variables and body uses them", () => {
  const css = read("web/styles.css");
  for (const name of ["--bg-from", "--bg-to", "--bg-angle"]) assert.match(css, new RegExp(`${name}:`));
  assert.match(css, /\[data-theme="dark"\] \{[^}]*--bg-from:/);
  assert.match(css, /body \{[^}]*linear-gradient\(var\(--bg-angle\), var\(--bg-from\), var\(--bg-to\)\)/);
});

test("theme.js reads the saved background for the resolved theme", () => {
  const source = read("web/theme.js");
  assert.match(source, /jaiph-background-dark/);
  assert.match(source, /jaiph-background"/);
});

test("Settings has an Appearance panel with theme and a reset", () => {
  const source = read("web/views/settings.js");
  assert.match(source, /Appearance \(\$\{theme\}\)/);
  assert.match(source, /"Light"/);
  assert.match(source, /"Dark"/);
  assert.match(source, /Reset to default/);
  assert.match(source, /light: \{ from: "#6b7280", to: "#fefefe", angle: 135 \}/);
  assert.match(source, /dark: \{ from: "#0d1117", to: "#1c2733", angle: 135 \}/);
  assert.match(read("web/views/chrome.js"), /jaiph-theme/);
});

test("dark CSS defaults match the Appearance panel dark default", () => {
  const css = read("web/styles.css");
  const block = css.match(/\[data-theme="dark"\] \{([^}]+)\}/)[1];
  assert.match(block, /--bg-from: #0d1117;/);
  assert.match(block, /--bg-to: #1c2733;/);
  assert.match(block, /--bg-angle: 135deg;/);
});

test("validator accepts good values and rejects bad ones", () => {
  assert.deepEqual(validBackground({ from: "#aabbcc", to: "#001122", angle: 90 }), { from: "#aabbcc", to: "#001122", angle: 90 });
  for (const bad of [null, {}, { from: "red", to: "#001122", angle: 90 }, { from: "#aabbcc", to: "#00112", angle: 90 },
    { from: "#aabbcc", to: "#001122", angle: -1 }, { from: "#aabbcc", to: "#001122", angle: 361 }, { from: "#aabbcc", to: "#001122", angle: "90" }]) {
    assert.equal(validBackground(bad), null);
  }
});

test("savedBackground ignores invalid JSON and values", () => {
  assert.equal(savedBackground("light", () => "{nope"), null);
  assert.equal(savedBackground("light", () => null), null);
  assert.equal(savedBackground("light", () => JSON.stringify({ from: "x", to: "y", angle: 1 })), null);
  assert.deepEqual(savedBackground("light", () => JSON.stringify({ from: "#000000", to: "#ffffff", angle: 45 })), { from: "#000000", to: "#ffffff", angle: 45 });
});

test("savedBackground and saveBackground use a key per theme", () => {
  const light = { from: "#000000", to: "#ffffff", angle: 45 };
  const dark = { from: "#111111", to: "#222222", angle: 90 };
  saveBackground(light, "light");
  saveBackground(dark, "dark");
  assert.equal(stored[KEY], JSON.stringify(light));
  assert.equal(stored[KEY_DARK], JSON.stringify(dark));
  assert.deepEqual(savedBackground("light"), light);
  assert.deepEqual(savedBackground("dark"), dark);
  saveBackground({ from: "#abcdef", to: "#123456", angle: 0 }, "light");
  assert.deepEqual(savedBackground("dark"), dark);
  resetBackground("light");
  assert.equal(savedBackground("light"), null);
  assert.deepEqual(savedBackground("dark"), dark);
  assert.equal(KEY, "jaiph-background");
  assert.equal(KEY_DARK, "jaiph-background-dark");
});

test("feed pin grid applies to timeline rows only, not list items inside bubbles", () => {
  const css = read("web/styles.css");
  assert.match(css, /\.feed > li \{/);
  assert.doesNotMatch(css, /\.feed li \{/);
});
