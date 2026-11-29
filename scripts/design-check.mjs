// Compares a fresh render of the design preview with docs/design/design.png
// (docs/visual-guide.md); `--update` rewrites the reference after an approved
// design change. Without Chrome it says so and exits 0.
import { existsSync, writeFileSync } from "node:fs";
import { digest, findChrome, REFERENCE, renderPreview } from "../test/design-render.mjs";
import { readFileSync } from "node:fs";

const chrome = findChrome();
if (!chrome) {
  console.log("design:check skipped: no Chrome found (set CHROME to its path)");
  process.exit(0);
}
const shot = renderPreview(chrome);
if (process.argv.includes("--update") || !existsSync(REFERENCE)) {
  writeFileSync(REFERENCE, shot);
  console.log(`design reference written: ${REFERENCE}`);
} else if (digest(shot) === digest(readFileSync(REFERENCE))) {
  console.log("design:check: the render matches docs/design/design.png");
} else {
  const out = REFERENCE.replace(/\.png$/, ".new.png");
  writeFileSync(out, shot);
  console.error(`design:check: the render differs from docs/design/design.png; see ${out}`);
  process.exitCode = 1;
}
