// The stand-in human behind each factory. One step does what a maintainer
// does between coffees: answer the gates, then move commits between their
// checkout and the shared origin.
//
//   - attention: retry, at most `retries` times per issue
//   - review (a patch the factory would not merge alone): approve it
//   - the workflow adaptation the factory proposes on its first start: reject it
//   - checkout behind the origin: fast-forward it (the factory then syncs)
//   - checkout ahead of the origin: push (fast-forward only)
//   - checkout and origin diverged: reset the checkout to the origin; the
//     factory's clone still holds its commits and merges the origin into them
//   - the factory's clone has commits the checkout lacks: ask it to pull

import { git, isAncestor, tryGit } from "./world.mjs";

export class Operator {
  constructor({ retries, origin, log }) {
    this.retries = retries;
    this.origin = origin;
    this.log = log;
    this.counts = new Map();
  }

  // Counts how often the human did `what` to an issue; false once over `max`.
  allow(key, max) {
    const count = this.counts.get(key) ?? 0;
    if (count >= max) return false;
    this.counts.set(key, count + 1);
    return true;
  }

  async act(factory, id, action) {
    try {
      await factory.api(`/api/issues/${id}/action`, { action });
      this.log(`${factory.name}: human ${action} ${id}`);
    } catch (error) {
      this.log(`${factory.name}: human ${action} ${id} refused: ${error.message}`);
    }
  }

  async gates(factory, issues) {
    for (const issue of issues) {
      if (issue.source === "init" && issue.type === "flows" && ["ready", "plan_review", "review", "attention"].includes(issue.state)) {
        if (this.allow(`${factory.name}:${issue.id}:reject`, 1)) await this.act(factory, issue.id, "reject");
      } else if (issue.state === "attention") {
        if (this.allow(`${factory.name}:${issue.id}:retry`, this.retries)) await this.act(factory, issue.id, "retry");
      } else if (issue.state === "review") {
        if (this.allow(`${factory.name}:${issue.id}:approve`, 3)) await this.act(factory, issue.id, "approve");
      } else if (issue.state === "plan_review") {
        if (this.allow(`${factory.name}:${issue.id}:approve_plan`, 3)) await this.act(factory, issue.id, "approve_plan");
      }
    }
  }

  // Moves commits between the factory's checkout and the origin. Leaves the
  // checkout alone while the factory is writing to it or about to.
  async exchange(factory, status) {
    const { clone } = status;
    if (clone.busy || clone.pull?.pending) return;
    const dir = factory.workspace;
    git(dir, "fetch", "--quiet", "origin");
    const mine = git(dir, "rev-parse", "HEAD");
    const theirs = git(dir, "rev-parse", "origin/main");
    if (mine !== theirs) {
      if (isAncestor(dir, mine, theirs)) {
        git(dir, "merge", "--quiet", "--ff-only", "origin/main");
      } else if (isAncestor(dir, theirs, mine)) {
        if (tryGit(dir, "push", "--quiet", "origin", "main") !== null) {
          this.origin.observe();
          this.log(`${factory.name}: pushed ${mine.slice(0, 8)} to the origin`);
        }
      } else {
        // Diverged. The commits are the factory's, so its clone keeps them.
        git(dir, "reset", "--quiet", "--hard", "origin/main");
      }
      return;
    }
    if (clone.ahead > 0 && !clone.needs_sync && !clone.sync_error) {
      await factory.api("/api/clone/pull", {});
    }
  }

  async step(factory) {
    if (!factory.alive || !factory.base) return null;
    const read = await factory.read();
    await this.gates(factory, read.issues);
    await this.exchange(factory, read.status);
    return read;
  }
}
