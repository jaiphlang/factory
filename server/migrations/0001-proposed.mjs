// Issues used to wait in "proposed" until a person accepted them. They now
// start at triage, and a workflow edit starts at build. Running this again
// changes nothing: only an issue still in "proposed" is moved.

export const id = "0001-proposed";
export const touches = ["ledger"];

export async function up(ctx) {
  for (const issue of ctx.store.listIssues()) {
    if (issue.state !== "proposed") continue;
    const flows = issue.type === "flows";
    await ctx.store.transition(
      issue,
      flows ? "ready" : "queued",
      "factory",
      `sent to ${flows ? "build" : "triage"}: issues no longer wait to be accepted`,
    );
  }
}
