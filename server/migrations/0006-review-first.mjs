// The agent review now reads the builder's patch right after the build,
// and Integrate replays, tests and lands approved patches. An issue stored
// waiting for the check ("reviewed"), or in a check or a rebase when the
// factory stopped ("merging"), goes to built: the agent review runs on its
// patch. One cut off while landing goes to Needs attention, because the old
// landing may have committed. Approved issues stay approved: they wait for
// Integrate. The marks of the old order are dropped. Running this again
// changes nothing.

export const id = "0006-review-first";
export const touches = ["ledger"];

const OLD_MARKS = ["review_before_check", "rebasing", "rebase_failures", "rebased", "batch_conflict"];

export function up(ctx) {
  for (const issue of ctx.store.listIssues()) {
    let changed = false;
    for (const key of OLD_MARKS) {
      if (key in issue) {
        delete issue[key];
        changed = true;
      }
    }
    if (issue.patch && "batch" in issue.patch) {
      delete issue.patch.batch;
      changed = true;
    }
    if (issue.type !== "sync" && ["reviewed", "merging"].includes(issue.state) && issue.patch) {
      ctx.store.transition(issue, "built", "factory", "the agent review now runs on the builder's patch first; Integrate tests it after approval");
      continue;
    }
    if (issue.type !== "sync" && issue.state === "landing") {
      issue.error = "The factory stopped while this patch was landing, before Integrate took landing over. The old landing may have committed it: check the factory's clone, then retry (it integrates again) or reject.";
      issue.failed_from = "approved";
      ctx.store.transition(issue, "attention", "factory", "the landing was cut off by the switch to Integrate");
      continue;
    }
    // Retry from Needs attention goes to the agent review, never straight
    // to Integrate: no one approved these patches.
    if (issue.failed_from === "reviewed") {
      issue.failed_from = issue.patch ? "built" : "queued";
      changed = true;
    }
    if (changed) ctx.store.saveIssue(issue);
  }
}
