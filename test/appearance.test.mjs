// The page background gradient: styles, the pre-paint script, the Settings
// panel and the validator.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { savedBackground, validBackground } from "../web/lib/background.js";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("styles define the gradient variables and body uses them", () => {
  const css = read("web/styles.css");
  for (const name of ["--bg-from", "--bg-to", "--bg-angle"]) assert.match(css, new RegExp(`${name}:`));
  assert.match(css, /\[data-theme="dark"\] \{[^}]*--bg-from:/);
  assert.match(css, /body \{[^}]*linear-gradient\(var\(--bg-angle\), var\(--bg-from\), var\(--bg-to\)\)/);
});

test("theme.js reads the saved background", () => {
  assert.match(read("web/theme.js"), /jaiph-background/);
});

test("Settings has an Appearance panel with theme and a reset", () => {
  const source = read("web/views/settings.js");
  assert.match(source, /"Appearance"/);
  assert.match(source, /"Light"/);
  assert.match(source, /"Dark"/);
  assert.match(source, /jaiph-theme/);
  assert.match(source, /Reset to default/);
});

test("validator accepts good values and rejects bad ones", () => {
  assert.deepEqual(validBackground({ from: "#aabbcc", to: "#001122", angle: 90 }), { from: "#aabbcc", to: "#001122", angle: 90 });
  for (const bad of [null, {}, { from: "red", to: "#001122", angle: 90 }, { from: "#aabbcc", to: "#00112", angle: 90 },
    { from: "#aabbcc", to: "#001122", angle: -1 }, { from: "#aabbcc", to: "#001122", angle: 361 }, { from: "#aabbcc", to: "#001122", angle: "90" }]) {
    assert.equal(validBackground(bad), null);
  }
});

test("savedBackground ignores invalid JSON and values", () => {
  assert.equal(savedBackground(() => "{nope"), null);
  assert.equal(savedBackground(() => null), null);
  assert.equal(savedBackground(() => JSON.stringify({ from: "x", to: "y", angle: 1 })), null);
  assert.deepEqual(savedBackground(() => JSON.stringify({ from: "#000000", to: "#ffffff", angle: 45 })), { from: "#000000", to: "#ffffff", angle: 45 });
});
