// The header brand and the browser tab use one icon, served from web/.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { base, useFactory } from "./harness.mjs";

useFactory();

const web = new URL("../web/", import.meta.url);
const html = readFileSync(new URL("index.html", web), "utf8");

test("index.html links an icon that exists in web/ and the server serves it", async () => {
  const href = html.match(/<link rel="icon" href="([^"]+)"/)?.[1];
  assert.ok(href, "no rel=icon link");
  assert.ok(existsSync(new URL(href.replace(/^\//, ""), web)), `web/${href} is missing`);
  const response = await fetch(`${base}/${href.replace(/^\//, "")}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.match(response.headers.get("content-security-policy"), /img-src 'self'/);
});

test("the header brand shows the same icon", () => {
  const href = html.match(/<link rel="icon" href="([^"]+)"/)[1];
  assert.match(html, new RegExp(`<img class="brand-mark" src="${href}"`));
});
