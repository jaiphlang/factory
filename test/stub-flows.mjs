// The workflows every test factory runs: the hand-written stub set in
// test/fixtures/stub-flows, never the shipped flows/ (test/stub-flows.test.mjs
// enforces it). A test that starts a factory sets up its repository with
// initStubRepository, or calls installStubFlows after initRepository.

import { cpSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { initRepository } from "../server/workspace/index.mjs";

export const stubFlows = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "stub-flows");

// Replaces the workflows `init` copied into `repo` with the stub set.
export function installStubFlows(repo) {
  const flows = join(repo, ".jaiph", "factory", "flows");
  rmSync(flows, { recursive: true, force: true });
  cpSync(stubFlows, flows, { recursive: true, filter: (path) => !path.endsWith("README.md") });
}

export function initStubRepository(repo, options) {
  const result = initRepository(repo, options);
  installStubFlows(repo);
  return result;
}
