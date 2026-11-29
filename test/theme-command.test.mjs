// The palette's colour theme switch: label, effect and search.

import assert from "node:assert/strict";
import { test } from "node:test";

import { commandText, filterItems } from "../web/lib/shortcuts.js";

const stored = {};
const attrs = {};
globalThis.localStorage = {
  getItem: (key) => (key in stored ? stored[key] : null),
  setItem: (key, value) => { stored[key] = String(value); },
  removeItem: (key) => { delete stored[key]; },
};
globalThis.document = {
  getElementById: () => null,
  documentElement: {
    getAttribute: (name) => attrs[name] ?? null,
    setAttribute: (name, value) => { attrs[name] = value; },
    removeAttribute: (name) => { delete attrs[name]; },
    style: { setProperty() {}, removeProperty() {} },
  },
};
globalThis.location = { hash: "#/" };

const { buildCommands } = await import("../web/views/commands.js");
const { hooks } = await import("../web/lib/state.js");
hooks.refresh = () => {};

test("the theme command names the other theme and flips it", () => {
  const theme = buildCommands().find((command) => command.id === "theme");
  assert.ok(theme);
  assert.equal(theme.keys, undefined);
  assert.equal(theme.label, "Switch to dark mode");
  theme.run();
  assert.equal(attrs["data-theme"], "dark");
  assert.equal(stored["jaiph-theme"], "dark");
  assert.equal(theme.label, "Switch to light mode");
  theme.run();
  assert.equal(attrs["data-theme"], undefined);
  assert.equal(stored["jaiph-theme"], "light");
});

test("searching theme, dark or light lists it", () => {
  const theme = buildCommands().find((command) => command.id === "theme");
  const rows = [{ text: commandText(theme), theme }, { text: "New issue" }];
  for (const query of ["theme", "dark", "light"]) assert.equal(filterItems(rows, query)[0].theme, theme);
});
