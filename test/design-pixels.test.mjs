// The design preview, rendered, must match docs/design/design.png pixel for
// pixel (docs/visual-guide.md). It needs a local Chrome; where there is none
// (the factory's Linux container) the test is skipped and the lock test
// (design-lock.test.mjs) still guards every token and rule.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";

import { digest, findChrome, REFERENCE, renderPreview } from "./design-render.mjs";

const chrome = findChrome();

test("the design preview renders exactly as docs/design/design.png", { skip: chrome ? false : "no Chrome on this machine" }, () => {
  const shot = renderPreview(chrome);
  if (digest(shot) === digest(readFileSync(REFERENCE))) return;
  const out = REFERENCE.replace(/\.png$/, ".new.png");
  writeFileSync(out, shot);
  assert.fail(`The design preview no longer renders as docs/design/design.png; the new render is ${out}. If the change is approved, update docs/visual-guide.md and run npm run design:lock.`);
});

test("?static stops every animation on the design preview", () => {
  const page = readFileSync(new URL("../web/design-preview.html", import.meta.url), "utf8");
  assert.match(page, /<script src="design-preview\.js" defer><\/script>/);
  assert.match(page, /\.static-preview \*, \.static-preview \*::before, \.static-preview \*::after \{ animation: none !important;/);
  const script = readFileSync(new URL("../web/design-preview.js", import.meta.url), "utf8");
  assert.match(script, /has\("static"\)[\s\S]*classList\.add\("static-preview"\)/);
});
