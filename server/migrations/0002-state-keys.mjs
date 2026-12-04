// Rewrites legacy policy keys in the ledger's state.json (plan_approval and
// the keys the factory no longer reads). Folding those settings into
// factory.json stays the settings save after the workers start.

export const id = "0002-state-keys";
export const touches = ["state.json"];

export async function up(ctx) {
  const policy = ctx.store.state.policy;
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return;
  if (typeof ctx.migratePolicy !== "function") throw new Error("no policy rewrite was provided");
  const next = ctx.migratePolicy(policy);
  if (JSON.stringify(next) === JSON.stringify(policy)) return;
  ctx.store.state.policy = next;
  await ctx.store.saveState();
}
