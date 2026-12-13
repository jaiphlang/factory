// `jaiph-factory init`: adopt the factory in a repository.
//
// Copies the workflows, the skills the audits use, and a behaviour file into
// .jaiph/factory of the working tree. It does not commit: you review what
// you are adopting and commit it yourself. From then on the repository owns
// those files.

import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { FACTORY_HOME } from "./config.mjs";
import { SHIPPED, shippedHashes, walk } from "./repo.mjs";

// The package index is at the import cap, so the launcher's entries pass through here.
export { checkPendingUpdate, openUpdate, releaseTag, rollbackBackupName, settleUpdate } from "./update.mjs";
export {
  childEnv, classifyLauncher, clearRestartMarker, envStamp, forgetLauncher, noteChildEnv, openLauncher, processCommand, recordPath, requestLauncher, socketPathFor, takeRestartMarker, writeRestartMarker,
} from "./launcher.mjs";

// Guesses the command that proves a change is good. It is only a starting
// point; the answer is written to factory.json for a human to correct.
export function detectCheck(workspace) {
  const has = (name) => existsSync(join(workspace, name));
  if (has("package.json")) {
    try {
      const scripts = JSON.parse(readFileSync(join(workspace, "package.json"), "utf8")).scripts ?? {};
      if (scripts.test && !/no test specified/.test(scripts.test)) {
        const install = has("pnpm-lock.yaml") ? "pnpm install --frozen-lockfile" : has("yarn.lock") ? "yarn install --frozen-lockfile" : has("package-lock.json") ? "npm ci" : "npm install";
        const run = has("pnpm-lock.yaml") ? "pnpm test" : has("yarn.lock") ? "yarn test" : "npm test";
        return { command: `${install} && ${run}`, from: "the test script in package.json" };
      }
    } catch {
      // An unreadable package.json is not a reason to fail init.
    }
  }
  if (has("Cargo.toml")) return { command: "cargo test", from: "Cargo.toml" };
  if (has("go.mod")) return { command: "go test ./...", from: "go.mod" };
  if (has("Makefile") && /^test:/m.test(readFileSync(join(workspace, "Makefile"), "utf8"))) return { command: "make test", from: "the test target in the Makefile" };
  if (has("pyproject.toml") || has("pytest.ini") || has("tox.ini")) return { command: "python3 -m pytest", from: "the Python project files" };
  return { command: "", from: "" };
}

export function initRepository(workspace, { check, force = false, home = FACTORY_HOME } = {}) {
  const target = join(workspace, ".jaiph", "factory");
  const written = [];
  const kept = [];
  const put = (relative, write) => {
    const file = join(target, relative);
    if (existsSync(file) && !force) {
      kept.push(relative);
      return;
    }
    mkdirSync(dirname(file), { recursive: true });
    write(file);
    written.push(relative);
  };

  for (const part of SHIPPED) {
    for (const path of walk(join(home, part))) {
      put(`${part}/${path}`, (file) => cpSync(join(home, part, path), file));
    }
  }

  const detected = check === undefined ? detectCheck(workspace) : { command: String(check), from: "--check" };
  put("factory.json", (file) => {
    const defaults = JSON.parse(readFileSync(join(home, "factory.config.json"), "utf8"));
    writeFileSync(file, `${JSON.stringify({ ...defaults, check: detected.command }, null, 2)}\n`);
  });
  // Records which shipped version each file came from, so a later factory
  // version can say "this file changed" without overwriting anything.
  put("shipped.json", (file) => writeFileSync(file, `${JSON.stringify({
    note: "Hashes of the workflow files as the factory shipped them when they were copied here. Used to tell you when a newer factory ships a changed file.",
    files: shippedHashes(home),
  }, null, 2)}\n`));

  // The audits ship with the skills they follow; triage reads the
  // child factories' data with the Parent factory skill.
  put("skills.json", (file) => writeFileSync(file, `${JSON.stringify({
    note: "Which steps of the factory see which skill. Edited from the Skills & tools page.",
    stages: { diataxis: ["audit"], "docs-parity": ["audit"], "parent-factory": ["triage"], "security-audit": ["audit"] },
  }, null, 2)}\n`));

  // The run journal and the factory's state are not source.
  const ignore = join(workspace, ".gitignore");
  const current = existsSync(ignore) ? readFileSync(ignore, "utf8") : "";
  const lines = current.split("\n").map((line) => line.trim());
  const wanted = [".jaiph/runs/", ".jaiph/factory/state/"].filter((entry) =>
    !lines.some((line) => [entry, entry.replace(/\/$/, ""), `/${entry}`, ".jaiph/", ".jaiph"].includes(line)));
  if (wanted.length) {
    writeFileSync(ignore, `${current}${current && !current.endsWith("\n") ? "\n" : ""}${wanted.join("\n")}\n`);
  }

  const savedCheck = JSON.parse(readFileSync(join(target, "factory.json"), "utf8")).check ?? "";
  return { target, written, kept, check: savedCheck, detected, ignored: wanted };
}
