// A run on a remote worker that cannot be reached, or that the worker no
// longer knows, fails with a plain reason. It is never started again on this
// machine: agents run only where worker_host says. A dropped connection is
// not a loss; the tunnel opens again and the run is read again by its id. A
// run counts as unreachable after UNREACHABLE_MS without an answer.

import { STAGES, stageKey, stageLabel } from "./stages.mjs";

export const UNREACHABLE_MS = 10 * 60000;

// The run answered: it is not missing.
export function remoteReached(factory, entry) {
  factory.remoteMisses?.delete(entry.run_id);
}

// Ends `entry` with `text`, on its issue when a stage of it is running.
export async function failRemoteRun(factory, entry, text) {
  factory.remoteMisses?.delete(entry.run_id);
  await factory.store.removeActive(entry.run_id);
  void factory.workers?.releaseRun?.(entry.run_id);
  const issue = entry.issue ? factory.store.getIssue(entry.issue) : null;
  const stage = entry.stage ? stageKey(entry.stage) : "";
  if (issue && STAGES[stage] && issue.state === STAGES[stage].during) {
    const record = issue.runs.find((item) => item.run_id === entry.run_id);
    if (record) record.status = "failed";
    await factory.needsAttention(issue, STAGES[stage].from, text, `${stageLabel(stage)} failed`);
    return;
  }
  factory.log(text);
}

// Settle found the worker without the run, or its run interrupted.
export async function remoteLost(factory, entry) {
  const host = factory.workers.byRun(entry).host;
  await failRemoteRun(factory, entry, `The agent worker on ${host} no longer has this run: it was probably stopped with the factory. It was not started again on this machine. Retry runs it again.`);
}

// The worker did not answer for this run. Fails it once that has lasted
// UNREACHABLE_MS; returns whether it did.
export async function remoteUnreached(factory, entry) {
  const misses = (factory.remoteMisses ??= new Map());
  const now = factory.clock.wall();
  const first = misses.get(entry.run_id) ?? now;
  misses.set(entry.run_id, first);
  const limit = factory.unreachableMs ?? UNREACHABLE_MS;
  if (now - first < limit) return false;
  const host = factory.workers.byRun(entry).host;
  await failRemoteRun(factory, entry, `The agent worker on ${host} has not answered for ${Math.round((now - first) / 60000)} minutes, so this run was marked failed. It was not started again on this machine. Retry runs it again once the host is back.`);
  return true;
}
