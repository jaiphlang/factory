// Renders web/design.html with a local Chrome and compares it with the
// reference render docs/design/design.png (docs/visual-guide.md). `--update`
// rewrites the reference after an approved design change. Without Chrome it
// says so and exits 0: the lock test (test/design-lock.test.mjs) is what CI runs.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CANDIDATES = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
].filter(Boolean);
const chrome = CANDIDATES.find((path) => existsSync(path));
const page = fileURLToPath(new URL("../web/design.html", import.meta.url));
const reference = fileURLToPath(new URL("../docs/design/design.png", import.meta.url));
const update = process.argv.includes("--update");

if (!chrome) {
  console.log("design:check skipped: no Chrome found (set CHROME to its path)");
  process.exit(0);
}
const dir = mkdtempSync(join(tmpdir(), "design-check-"));
const shot = join(dir, "design.png");
try {
  execFileSync(chrome, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-prefers-reduced-motion",
    "--force-device-scale-factor=1", "--window-size=1600,4600", `--screenshot=${shot}`, `file://${page}`], { stdio: "ignore" });
  if (update || !existsSync(reference)) {
    copyFileSync(shot, reference);
    console.log(`design reference written: ${reference}`);
    process.exit(0);
  }
  const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
  if (hash(shot) === hash(reference)) {
    console.log("design:check: the render matches docs/design/design.png");
  } else {
    const out = reference.replace(/\.png$/, ".new.png");
    copyFileSync(shot, out);
    console.error(`design:check: the render differs from docs/design/design.png; see ${out}`);
    process.exitCode = 1;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
