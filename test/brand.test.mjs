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

test("the logo and title share the tab centre line; the project name hangs under the title", () => {
  const css = readFileSync(new URL("styles.css", web), "utf8");
  assert.match(css, /\.top \{[^}]*align-items: center/);
  assert.match(css, /\.top \{[^}]*min-height: 64px/);
  assert.match(css, /\.brand \{[^}]*align-items: center/);
  assert.match(css, /\.brand \{[^}]*height: 48px/);
  assert.match(css, /\.brand \{[^}]*min-height: 0/);
  assert.doesNotMatch(css, /\.brand \{[^}]*align-items: flex-start/);
  assert.match(css, /\.brand-text \{[^}]*grid-template-rows: 48px 0/);
  assert.match(css, /\.brand-text strong \{[^}]*line-height: 48px/);
  assert.match(css, /\.brand small \{[^}]*align-self: start/);
  assert.match(css, /\.brand small \{[^}]*max-width: 22ch/);
  assert.match(css, /\.brand small \{[^}]*text-overflow: ellipsis/);
  const mark = css.match(/\.brand-mark \{[^}]*\}/)[0];
  assert.match(mark, /display: block/);
  assert.match(mark, /width: 48px/);
  assert.match(mark, /height: 48px/);
  assert.doesNotMatch(mark, /(?:width|height): (?:24|32)px/);
  assert.match(html, /<img class="brand-mark"[^>]*width="48"[^>]*height="48"/);
  assert.doesNotMatch(css.match(/\.nav-key \{[^}]*\}/)[0], /font-size: (?!inherit)/);
  assert.match(html, /<strong>Jaiph Factory<\/strong>\s*<small id="project"><\/small>/);
});
