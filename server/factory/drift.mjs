// Which code each half of the factory runs, and catching the control plane
// up with its clone. The workflows run from the clone and change the moment
// a patch lands; the control plane (server/, web/, docker/, contract.json,
// bin/) runs from your checkout and changes only after a pull and a restart.
// When the factory works on its own repository, commits in the clone that
// change that code are drift: shown in the status, with Pull and restart.
//
// Pull and restart queues the pull (clone.mjs), which may first wait for a
// conflict issue to land; the tick goes on meanwhile. Then the process exits
// for its launcher to start it again. The factory does it by itself only
// when it is safe: see autoBlocker.

import { realpathSync } from "node:fs";

import { ActionError } from "../core/errors.mjs";

// The factory's own code, as paths in its repository.
export const OWN_CODE = ["server", "web", "docker", "contract.json", "bin"];
// How long an automatic restart waits for runs in flight before it cuts
// them off; they go back in line as on any restart.
export const DRAIN_MS = 30 * 60 * 1000;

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

// Why the factory would not pull and restart by itself now, or "" when it
// would. Checked again before the restart itself.
export function autoBlocker(factory) {
  const { workspace, supervised } = factory.config;
  if (!factory.policy?.auto_update) return "automatic updates are off in Settings";
  if (!supervised) return "it was not started by jaiph-factory start or a supervisor that restarts it (FACTORY_SUPERVISED)";
  if (factory.paused) return "the factory is paused";
  const branch = factory.repo.tryGit(workspace, "symbolic-ref", "--quiet", "--short", "HEAD");
  if (branch !== factory.baseBranch) return `your checkout is not on ${factory.baseBranch}`;
  const changes = factory.repo.tryGit(workspace, "status", "--porcelain", "--untracked-files=no");
  if (changes === null || changes !== "") return "your checkout has uncommitted changes";
  if (factory.syncProblem() || factory.conflictIssue()) return "a sync conflict is being resolved";
  if (factory.store.state.code_restart?.head === factory.repo.head()) return "it already restarted once for these commits";
  return "";
}

// What the status shows: the commit each half runs, the drift, and whether
// the factory catches up by itself. null when it does not run from the
// checkout it works on.
export function codeStatus(factory) {
  if (!factory.code) return null;
  const behind = codeDrift(factory);
  const fallback = factory.workers.problems?.().find((problem) => problem.commit)?.commit;
  return {
    running: factory.code.running,
    workflows: fallback || factory.repo.head(),
    behind: behind.slice(0, 10),
    behind_count: behind.length,
    auto: behind.length ? autoBlocker(factory) : "",
    updating: factory.update ? { by: factory.update.by, step: factory.update.pulling ? "pull" : "restart" } : null,
    failed: factory.updateError ?? "",
  };
}

// Pulls (when your checkout lacks the clone's commits) and restarts.
function begin(factory, by) {
  factory.updateError = "";
  const pulling = factory.repo.ahead() > 0;
  // A pull already queued or running is the one to wait for.
  const queued = factory.store.state.pull?.pending || factory.store.state.active.some((entry) => entry.def === "pull_into");
  if (pulling && !queued) factory.pullIntoWorkspace();
  factory.update = { by, at: Date.now(), pulling: pulling || queued };
  factory.log(`${by === "human" ? "pull and restart" : "the clone has newer factory code: pulling and restarting"}`);
}

// The Pull and restart button.
export function pullAndRestart(factory) {
  if (!factory.config.supervised) {
    throw new ActionError("This factory was not started by jaiph-factory start or a supervisor that restarts it. Pull, then restart it yourself.");
  }
  // Under way by itself: you asked, so it restarts without waiting for runs.
  if (factory.update) {
    factory.update.by = "human";
    return;
  }
  begin(factory, "human");
}

// True while an automatic update waits for runs in flight before it
// restarts, and once a restart is on its way: nothing new starts, so
// nothing new is cut off.
export function draining(factory) {
  const update = factory.update;
  return Boolean(update && (update.restarting || (update.by === "factory" && !update.pulling && !factory.paused)));
}

function fail(factory, error) {
  factory.updateError = error;
  factory.update = null;
  factory.log(`pull and restart stopped: ${error}`);
}

// One step each tick. It never holds the tick: while the pull waits (for the
// lane, or for a conflict issue to land) everything else goes on.
export async function driveUpdate(factory, now = Date.now()) {
  if (!factory.update) {
    const head = factory.repo.head();
    // One try per clone head: a refused pull is not repeated every tick.
    if (factory.autoTried === head || codeDrift(factory).length === 0 || autoBlocker(factory)) return;
    factory.autoTried = head;
    begin(factory, "factory");
  }
  const update = factory.update;
  if (update.pulling) {
    if (factory.store.state.pull?.pending || factory.store.state.active.some((entry) => entry.def === "pull_into")) return;
    update.pulling = false;
    if (factory.store.state.pull && !factory.store.state.pull.ok) return fail(factory, `the pull was refused: ${factory.store.state.pull.error}`);
    update.at = now;
  }
  if (update.by === "factory") {
    // Checked again: the checkout or a conflict may have changed meanwhile.
    const blocker = autoBlocker(factory);
    if (factory.paused) return;
    if (blocker) return fail(factory, blocker);
    if (factory.store.state.active.length > 0 && now - update.at < DRAIN_MS) return;
    factory.store.state.code_restart = { head: factory.repo.head(), at: new Date(now).toISOString() };
    factory.store.saveState();
  }
  try {
    await factory.prepareRestart(update.by);
  } catch (error) {
    return fail(factory, error.message);
  }
  update.restarting = true;
  factory.onRestart?.();
}
