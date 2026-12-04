// Sync keeps history linear now: it rebases the factory's unshipped
// commits onto your branch, and an agent resolves a conflict in the sync
// run itself. Sync-conflict issues (type "sync", resolved as a merge
// commit) are no longer filed, so an open one is closed with a note, and a
// stored sync record that named one is dropped: the next tick syncs again
// the new way. The Activity notice that asked to approve one goes too.
// Running this again changes nothing.

export const id = "0008-linear-sync";
export const touches = ["ledger"];

const CLOSED = ["done", "reverted", "rejected", "split"];
const NOTE = "Sync conflicts are no longer resolved in an issue: the sync rebases the factory's commits onto your branch and resolves a conflict itself, so this one is closed.";

export async function up(ctx) {
  for (const issue of ctx.store.listIssues()) {
    if (issue.type !== "sync" || CLOSED.includes(issue.state)) continue;
    await ctx.store.say(issue, "factory", "comment", NOTE);
    await ctx.store.transition(issue, "rejected", "factory", "closed: sync rebases now, with no conflict issue");
  }
  const state = ctx.store.state;
  let changed = false;
  if (state.sync?.conflict) {
    state.sync = null;
    changed = true;
  }
  if ("conflict_approval" in state) {
    delete state.conflict_approval;
    changed = true;
  }
  if (changed) await ctx.store.saveState();
}
