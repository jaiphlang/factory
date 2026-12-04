// The last sync result kept in state, with when a failing error first appeared.
export async function recordSync(factory, record) {
  factory.repo?.invalidate?.();
  const prior = factory.store.state.sync;
  const at = new Date().toISOString();
  const next = { at, ok: false, status: "", error: "", summary: "", ...record };
  if (!next.ok) {
    const same = prior && !prior.ok && prior.error === next.error;
    next.since = same ? prior.since || prior.at : at;
  }
  factory.store.state.sync = next;
  await factory.store.saveState();
  const { ok, status, error } = next;
  factory.log(ok ? `synced with your ${factory.baseBranch}: ${status}` : `sync ${status === "unresolved" ? "stopped on a conflict" : "failed"}: ${error}`);
}
