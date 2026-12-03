// Renders the design preview (web/design-preview.html?static) with the worker
// image's headless Chrome: reduced motion forced and every animation stopped, so the same
// stylesheet always gives the same PNG. Shared by test/design-pixels.test.mjs
// and scripts/design-check.mjs.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const CONTAINER_CHROME = "/opt/chrome-headless-shell/chrome-headless-shell";
export const NO_CHROME_MESSAGE = "no worker-image Chrome here; run it through the worker image: docker run --rm -v \"$PWD\":/repo -w /repo --entrypoint npm jaiph-factory/worker:latest run design:check";

export const PAGE = fileURLToPath(new URL("../web/design-preview.html", import.meta.url));
export const REFERENCE = fileURLToPath(new URL("../docs/design/design.png", import.meta.url));

// The reference is rendered by the worker image's pinned headless Chrome, so
// only that one is used: FACTORY_CHROME first, then the container path. A
// desktop Chrome renders differently and can never match the reference.
export function findChrome(env = process.env, exists = existsSync) {
  return [env.FACTORY_CHROME, CONTAINER_CHROME].filter(Boolean).find((path) => exists(path)) ?? null;
}

// The PNG bytes of a fresh render.
export function renderPreview(chrome) {
  const dir = mkdtempSync(join(tmpdir(), "design-render-"));
  const shot = join(dir, "design.png");
  try {
    execFileSync(chrome, ["--headless", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--force-prefers-reduced-motion",
      "--force-device-scale-factor=1", "--window-size=1600,5000", `--screenshot=${shot}`, `file://${PAGE}?static`], { stdio: "ignore", timeout: 60000 });
    return readFileSync(shot);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
