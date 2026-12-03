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
    getAttribute: () => null, setAttribute() {}, removeAttribute() {},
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
  const source = read("web/views/appearance.js");
  assert.match(source, /Appearance \(\$\{theme\}\)/);
  assert.match(source, /"Light"/);
  assert.match(source, /"Dark"/);
  assert.match(source, /Reset to default/);
  assert.match(source, /light: \{ from: "#ffffff", to: "#e3e5e5", angle: 135 \}/);
  assert.match(source, /dark: \{ from: "#202225", to: "#383b3d", angle: 135 \}/);
  assert.match(read("web/views/chrome.js"), /jaiph-theme/);
});

test("dark CSS defaults match the Appearance panel dark default", () => {
  const css = read("web/styles.css");
  const block = css.match(/\[data-theme="dark"\] \{([^}]+)\}/)[1];
  assert.match(block, /--bg-from: var\(--uchu-yin-9\);/);
  assert.match(block, /--bg-to: var\(--uchu-yin-8\);/);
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

test("background image: validates, saves, loads, clears and rejects", async () => {
  const mod = await import("../web/lib/background-image.js");
  const mem = {};
  const storage = { getItem: (k) => mem[k] ?? null, setItem: (k, v) => { mem[k] = v; }, removeItem: (k) => { delete mem[k]; } };
  const url = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
  assert.equal(mod.savedImage(storage), null);
  mod.saveImage(url, storage);
  assert.equal(mem[mod.IMAGE_KEY], url);
  assert.equal(mod.savedImage(storage), url);
  mod.clearImage(storage);
  assert.equal(mod.savedImage(storage), null);
  mem[mod.IMAGE_KEY] = 'data:text/html;base64,AAAA"); x';
  assert.equal(mod.savedImage(storage), null);
  assert.throws(() => mod.saveImage("javascript:alert(1)", storage), /could not be used/);
  const full = { ...storage, setItem() { throw new Error("quota"); } };
  assert.throws(() => mod.saveImage(url, full), /too large/);
  assert.equal(mod.savedImage(storage), null);
  assert.ok(mod.rejectFile({ type: "text/plain", size: 10 }));
  assert.ok(mod.rejectFile({ type: "image/png", size: mod.MAX_FILE_BYTES + 1 }));
  assert.equal(mod.rejectFile({ type: "image/png", size: 10 }), null);
  assert.deepEqual(mod.fitSize(3840, 2160), { width: 1920, height: 1080 });
  assert.deepEqual(mod.fitSize(800, 600), { width: 800, height: 600 });
  const png = { type: "image/png", size: 10 };
  let drawn;
  assert.equal(await mod.encodeImage(png, async () => ({ width: 4000, height: 1000 }), (b, w, h) => { drawn = [w, h]; return url; }), url);
  assert.deepEqual(drawn, [1920, 480]);
  await assert.rejects(mod.encodeImage(png, async () => { throw new Error("x"); }), /could not be read/);
  await assert.rejects(mod.encodeImage({ type: "text/plain", size: 1 }), /image file/);
});

test("image background styles and pre-paint script exist", () => {
  assert.match(read("web/styles.css"), /html\[data-bg-image\] body \{[^}]*var\(--bg-image\) center \/ var\(--bg-size, cover\) var\(--bg-repeat, no-repeat\) fixed/);
  assert.match(read("web/theme.js"), /jaiph-background-image/);
});

test("background image fill mode: maps, falls back, clears", async () => {
  const mod = await import("../web/lib/background-image.js");
  const mem = {};
  const storage = { getItem: (k) => mem[k] ?? null, setItem: (k, v) => { mem[k] = v; }, removeItem: (k) => { delete mem[k]; } };
  const props = {};
  const root = { style: { setProperty: (k, v) => { props[k] = v; }, removeProperty: (k) => { delete props[k]; } }, setAttribute() {}, removeAttribute() {} };
  const expected = { fill: ["cover", "no-repeat"], fit: ["contain", "no-repeat"], stretch: ["100% 100%", "no-repeat"], mosaic: ["auto", "repeat"], center: ["auto", "no-repeat"] };
  for (const [name, [size, repeat]] of Object.entries(expected)) {
    mod.applyMode(name, root);
    assert.deepEqual([props["--bg-size"], props["--bg-repeat"]], [size, repeat]);
  }
  assert.deepEqual(Object.keys(mod.MODES), Object.keys(expected));
  mem[mod.MODE_KEY] = "mosaic";
  assert.equal(mod.savedMode(storage), "mosaic");
  mem[mod.MODE_KEY] = "bogus";
  assert.equal(mod.savedMode(storage), "fill");
  assert.equal(mod.validMode("toString"), "fill");
  mem[mod.MODE_KEY] = "fit";
  mod.clearImage(storage);
  assert.equal(mem[mod.MODE_KEY], undefined);
  assert.match(read("web/theme.js"), /jaiph-background-image-mode/);
});

test("only the Floor Activity feed stacks its text; History entries stay inline", () => {
  const css = read("web/styles.css");
  assert.match(css, /\.feed \.feed-what \{[^}]*display: grid/);
  assert.doesNotMatch(css, /\.feed \.what \{[^}]*display: grid/);
  assert.match(read("web/views/floor.js"), /class: "feed-what"/);
  assert.match(read("web/views/timeline.js"), /class: "what"/);
});

test("Activity rows without an issue put actor and time on a smaller second line", () => {
  const css = read("web/styles.css");
  assert.match(css, /\.feed \.feed-text \{[^}]*font-size: 14px/);
  assert.match(css, /\.feed \.feed-meta \{[^}]*font-size: 12px/);
  assert.match(read("web/views/floor.js"), /class: "feed-text" \}, event\.text\), h\("span", \{ class: "feed-meta muted" \}, `\$\{byName\(event\.by\)\} · \$\{ago\(event\.at\)\}`/);
});

test("Activity rows are tighter than shared list items", () => {
  const css = read("web/styles.css");
  assert.match(css, /\.feed\.activity > li \{[^}]*padding: var\(--space-4\) var\(--space-8\);/);
  assert.match(css, /\.item \{[^}]*padding: var\(--space-12\) var\(--space-8\);/);
  assert.match(css, /\.feed > li \{[^}]*padding: var\(--space-8\) 0;/);
});

test("Floor Activity Load more indents to the title column", () => {
  const css = read("web/styles.css");
  assert.match(css, /\.feed > li \{[^}]*grid-template-columns: 18px minmax\(0, 1fr\);[^}]*gap: var\(--space-12\)/);
  assert.match(css, /\.feed\.activity > li \{[^}]*grid-template-columns: 72px minmax\(0, 1fr\);[^}]*padding: var\(--space-4\) var\(--space-8\)/);
  assert.match(css, /\.feed-more \{[^}]*padding-left: calc\(72px \+ var\(--space-12\) \+ var\(--space-8\)\)/);
  assert.match(read("web/views/floor.js"), /class: "feed-more"/);
  assert.match(read("web/views/floor.js"), /class: "link"/);
});

test("styles keep no reading-width cap, so text and fields fill the container", () => {
  const css = read("web/styles.css");
  assert.doesNotMatch(css, /read-width/);
});
