// The agent review now returns a status (approve, reject or unsure) and a
// reason, like every stage (docs/contract.md). A stored review keeps the
// old recommendation (merge, reject, replan, unsure) and verdict_reason:
// they become status and reason, merge as approve and replan as reject
// (the review no longer sends a plan back to triage). Running this again
// changes nothing.

export const id = "0007-review-status";
export const touches = ["ledger"];

const STATUS = { merge: "approve", reject: "reject", replan: "reject", unsure: "unsure" };

export async function up(ctx) {
  // Each issue is changed on a draft and written by the store.
  for (const view of ctx.store.listIssues()) {
    const issue = ctx.store.draft(view);
    const review = issue.review;
    if (!review || typeof review !== "object" || !("recommendation" in review || "verdict_reason" in review)) continue;
    if ("recommendation" in review) {
      if (!review.status) review.status = STATUS[review.recommendation] ?? "unsure";
      delete review.recommendation;
    }
    if ("verdict_reason" in review) {
      if (!review.reason) review.reason = review.verdict_reason;
      delete review.verdict_reason;
    }
    await ctx.store.update(issue);
  }
}
