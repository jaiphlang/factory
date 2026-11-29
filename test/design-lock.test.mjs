// The design is locked (docs/visual-guide.md). Any change to a tag, phase
// circle, legend marker, decision card or button colour, size or rule fails
// here until the change is approved, documented, and the snapshot rewritten
// with `npm run design:lock`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { designLock } from "./design-lock.mjs";

const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
const locked = readFileSync(new URL("./fixtures/design-lock.txt", import.meta.url), "utf8");

test("the locked design is unchanged", () => {
  const now = designLock(css);
  if (now === locked) return;
  const a = locked.split("\n"), b = now.split("\n");
  const changed = [];
  for (let i = 0; i < Math.max(a.length, b.length) && changed.length < 8; i += 1) {
    if (a[i] !== b[i]) changed.push(`  locked: ${a[i] ?? "(none)"}\n  now:    ${b[i] ?? "(none)"}`);
  }
  assert.fail(`The design is locked (docs/visual-guide.md) and web/styles.css changed it:\n${changed.join("\n")}\nIf the change is approved, update docs/visual-guide.md and run npm run design:lock.`);
});

test("the reference page uses the stylesheet and the app's classes", () => {
  const page = readFileSync(new URL("../web/design-preview.html", import.meta.url), "utf8");
  assert.match(page, /<link rel="stylesheet" href="styles\.css">/);
  for (const cls of ["btn-approve", "btn-triage", "btn-plan", "btn-review", "btn-dark", "btn-ship", "chip phase phase-done", "chip bad attention", "chip score s-1", "line-legend"]) {
    assert.ok(page.includes(cls), cls);
  }
});

test("notices directly inside a stack have no bottom margin of their own", () => {
  const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.stack > \.notice,\s*\.stack > \.notice-fold,\s*\.stack > \.more-notices\s*\{\s*margin-bottom: 0;/);
});
