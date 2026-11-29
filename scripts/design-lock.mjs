// Rewrites test/fixtures/design-lock.txt from web/styles.css. Run it only
// when a design change has been approved and docs/visual-guide.md says so.
import { readFileSync, writeFileSync } from "node:fs";
import { designLock } from "../test/design-lock.mjs";

const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
writeFileSync(new URL("../test/fixtures/design-lock.txt", import.meta.url), designLock(css));
console.log("design lock snapshot rewritten");
