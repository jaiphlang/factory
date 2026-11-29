// Renders the design preview (web/design-preview.html?static) with a local
// Chrome: reduced motion forced and every animation stopped, so the same
// stylesheet always gives the same PNG. Shared by test/design-pixels.test.mjs
// and scripts/design-check.mjs.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CANDIDATES = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
].filter(Boolean);

export const PAGE = fileURLToPath(new URL("../web/design-preview.html", import.meta.url));
export const REFERENCE = fileURLToPath(new URL("../docs/design/design.png", import.meta.url));

export function findChrome() {
  return CANDIDATES.find((path) => existsSync(path)) ?? null;
}

// The PNG bytes of a fresh render.
export function renderPreview(chrome) {
  const dir = mkdtempSync(join(tmpdir(), "design-render-"));
  const shot = join(dir, "design.png");
  try {
    execFileSync(chrome, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-prefers-reduced-motion",
      "--force-device-scale-factor=1", "--window-size=1600,5000", `--screenshot=${shot}`, `file://${PAGE}?static`], { stdio: "ignore", timeout: 60000 });
    return readFileSync(shot);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
