// Which code each half of the factory runs. The workflows run from the clone and change the moment
// a patch lands; the control plane (server/, web/, docker/, contract.json,
// bin/) runs from your checkout and changes only after a pull and a restart.
// When the factory works on its own repository, commits in the clone that
// change that code are drift: shown in the status as a notice. Nothing here
// pulls or restarts: Ship does that (ship.mjs), and only a restart step in
// the repository's own ship flow restarts the factory.

import { realpathSync } from "node:fs";

// The factory's own code, as paths in its repository.
export const OWN_CODE = ["server", "web", "docker", "contract.json", "bin"];

const same = (a, b) => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
};

// Records the commit this process started from, when it runs from the
// checkout the factory works on. Called once at start (main.mjs).
export function noteRunningCode(factory) {
  const { home, workspace } = factory.config;
  const running = same(home, workspace) ? factory.repo.tryGit(home, "rev-parse", "HEAD") : null;
  factory.code = running ? { running, head: "", behind: [] } : null;
}

// Commits in the clone, newest first, that change the factory's own code
// and that this process does not have. Read again when the clone moves.
export function codeDrift(factory) {
  const code = factory.code;
  if (!code) return [];
  const head = factory.repo.head();
  if (code.head !== head) {
    // A start commit the clone has not taken yet reads as no drift.
    const out = factory.repo.tryGit(factory.config.cloneDir, "log", "--format=%H%x09%s", `${code.running}..${head}`, "--", ...OWN_CODE);
    code.behind = (out ?? "").split("\n").filter(Boolean).map((line) => {
      const [sha, ...subject] = line.split("\t");
      return { sha, subject: subject.join("\t") };
    });
    code.head = head;
  }
  return code.behind;
}

// What the status shows: the commit each half runs and the drift. null when
// it does not run from the checkout it works on. `restart`: a ship brought
// factory code to your checkout that this process does not run, because the
// ship flow does not restart it.
export function codeStatus(factory) {
  if (!factory.code) return null;
  const behind = codeDrift(factory);
  const fallback = factory.workers.problems?.().find((problem) => problem.commit)?.commit;
  const ahead = behind.length && factory.lastShip?.() ? new Set(factory.repo.aheadCommits?.() ?? []) : null;
  return {
    running: factory.code.running,
    workflows: fallback || factory.repo.head(),
    behind: behind.slice(0, 10),
    behind_count: behind.length,
    restart: Boolean(ahead) && behind.some((commit) => !ahead.has(commit.sha)),
  };
}
