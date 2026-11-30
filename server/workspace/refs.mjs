// What the clone says about your branch, kept until a branch moves.
//
// GET /api/status asks for the same four answers every few seconds, each
// a git process. They depend only on two refs: the clone's HEAD and your
// workspace branch. The refs are read from their files (no process), and
// the answers are computed again only when that pair changes.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const read = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

// The commit `ref` names in the repository at `dir`, from its loose file or
// packed-refs; "" when the ref is not there, null when the layout is one
// this does not read (a worktree, a reftable) and git has to answer.
function readRef(dir, ref) {
  const gitDir = join(dir, ".git");
  try {
    if (!statSync(gitDir).isDirectory()) return null;
  } catch {
    return null;
  }
  if (existsSync(join(gitDir, "reftable"))) return null;
  const loose = read(join(gitDir, ref))?.trim();
  if (loose !== undefined && loose !== null) return /^[0-9a-f]{40,64}$/.test(loose) ? loose : null;
  const packed = read(join(gitDir, "packed-refs"));
  for (const line of (packed ?? "").split("\n")) {
    const [sha, name] = line.split(" ");
    if (name === ref && /^[0-9a-f]{40,64}$/.test(sha)) return sha;
  }
  return "";
}

// The commit the clone's HEAD points at, or null when it cannot be read.
export function cloneHead(dir) {
  const head = read(join(dir, ".git", "HEAD"))?.trim();
  if (!head) return null;
  const symbolic = /^ref: (.+)$/.exec(head);
  if (!symbolic) return /^[0-9a-f]{40,64}$/.test(head) ? head : null;
  const sha = readRef(dir, symbolic[1]);
  return sha || null;
}

// The answers themselves, from git: how far the clone is ahead of your branch.
export function aheadOf(repo) {
  const { cloneDir } = repo.config;
  const upstream = repo.upstreamHead();
  if (!upstream) return { needsSync: false, ahead: 0, commits: [], log: [] };
  const needsSync = repo.tryGit(cloneDir, "merge-base", "--is-ancestor", upstream, "HEAD") === null;
  const out = repo.tryGit(cloneDir, "log", "--format=%H%x09%s", `${upstream}..HEAD`) ?? "";
  const log = out.split("\n").filter(Boolean).map((line) => {
    const [sha, ...subject] = line.split("\t");
    return { sha, subject: subject.join("\t") };
  });
  return { needsSync, ahead: log.length, commits: log.map((entry) => entry.sha), log };
}

export class AheadCache {
  constructor() {
    this.key = null;
    this.value = null;
  }

  invalidate() {
    this.key = null;
    this.value = null;
  }

  // The cached answers for the current pair of refs; `compute` runs when the
  // pair changed or cannot be read.
  get(config, branch, compute) {
    const clone = cloneHead(config.cloneDir);
    const upstream = readRef(config.workspace, `refs/heads/${branch}`);
    if (clone === null || upstream === null) {
      this.invalidate();
      return compute();
    }
    const key = `${clone}\n${upstream}`;
    if (this.key !== key) {
      this.value = compute();
      this.key = key;
    }
    return this.value;
  }
}
