import assert from "node:assert/strict";
import { test } from "node:test";

import { CONTAINER_CHROME, findChrome, NO_CHROME_MESSAGE } from "./design-render.mjs";

test("findChrome prefers FACTORY_CHROME, then the container path, and nothing else", () => {
  const all = () => true;
  assert.equal(findChrome({ FACTORY_CHROME: "/x/chrome", CHROME: "/y" }, all), "/x/chrome");
  assert.equal(findChrome({}, all), CONTAINER_CHROME);
  assert.equal(findChrome({ FACTORY_CHROME: "/x/chrome" }, (p) => p === CONTAINER_CHROME), CONTAINER_CHROME);
  assert.equal(findChrome({ CHROME: "/y" }, (p) => p === "/y" || p === "/usr/bin/google-chrome"), null);
});

test("the skip message points at the worker image", () => {
  assert.match(NO_CHROME_MESSAGE, /docker run/);
  assert.match(NO_CHROME_MESSAGE, /worker image/);
});
