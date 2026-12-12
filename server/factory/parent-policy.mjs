// A child reads its parent's merge policy over the parent's API and keeps
// the last one it got. The effective policy is that one, tightened by the
// child's own values (tighten.mjs). A parent that does not answer changes
// nothing: the last policy stays, and the child's looser values are not used.

import { SCORERS, migratePolicy, readScorer } from "../workspace/index.mjs";
import { isSelf, request } from "./remote.mjs";
import { GATE_KEYS, readParentPolicy, tightenPolicy } from "./tighten.mjs";

// The score minimums from the scorer files in the factory's clone. A file's
// minimum (its lowest passing label) is the gate; a value that factory.json,
// this machine or the ledger sets can only raise it. A missing scorer, or one
// the gate cannot use (such as the older band format), leaves the policy
// value as it was. `scorers` says, per scorer, which file and what it gave.
export function scorerMinimums(factory, own, given) {
  const policy = { ...own };
  const scorers = {};
  for (const { name, key } of SCORERS) {
    const read = factory.config.cloneDir ? readScorer(factory.config.cloneDir, name) : { path: "", error: "missing" };
    if (read.error) {
      scorers[name] = { path: read.path, error: read.error };
      continue;
    }
    const raised = given.has(key) && own[key] > read.minimum;
    policy[key] = raised ? own[key] : read.minimum;
    scorers[name] = { path: read.path, error: "", passing_score: read.passingScore, minimum: read.minimum, raised_to: raised ? own[key] : null };
  }
  // A patch rebuilt for its quality must not also pass on it.
  policy.rebuild_below_quality = Math.min(policy.rebuild_below_quality, policy.min_quality);
  return { policy, scorers };
}

// How often a running child asks again. A failure waits this long too, so a
// parent that is down does not add a timeout to every tick.
export const PARENT_POLICY_MS = 60_000;
const TIMEOUT_MS = 3000;

function hasParent(factory) {
  const parent = factory.config.parent;
  if (!parent?.url) return false;
  try {
    return !isSelf(factory, parent.url);
  } catch {
    return false;
  }
}

// The policy the factory runs with, and where each merge value came from.
// `sources` is null when this factory has no parent. `held` means a parent
// is set but no policy has been read yet, so nothing merges by itself.
export function policyGate(factory) {
  const legacy = migratePolicy(factory.store.state.policy);
  const given = new Set([...(factory.config.policySet ?? []), ...Object.keys(legacy)]);
  const { policy: own, scorers } = scorerMinimums(factory, { ...factory.config.policy, ...legacy }, given);
  if (!hasParent(factory)) return { policy: own, sources: null, notes: {}, held: false, stale: false, scorers };
  const ownKeys = new Set(factory.config.policySet ?? []);
  for (const key of GATE_KEYS) if (Object.hasOwn(legacy, key)) ownKeys.add(key);
  const parent = readParentPolicy(factory.store.state.parent_policy);
  const tightened = tightenPolicy(parent, own, ownKeys);
  return {
    policy: { ...own, ...tightened.values },
    sources: tightened.sources,
    notes: tightened.notes,
    held: tightened.held,
    stale: !tightened.held && Boolean(factory.parentPolicyError),
    scorers,
  };
}

// One read of the parent's policy. Keeps the previous policy on any failure,
// including an answer that is not a policy. No message holds the token.
export async function refreshParentPolicy(factory, now = factory.clock?.wall?.() ?? Date.now()) {
  const parent = factory.config.parent;
  if (!hasParent(factory)) return;
  if (factory.parentPolicyFlight) return factory.parentPolicyFlight;
  if (Number.isFinite(factory.parentPolicyAt) && now - factory.parentPolicyAt < PARENT_POLICY_MS) return;
  factory.parentPolicyAt = now;
  const ref = { ...parent, id: "parent", label: "the parent factory" };
  factory.parentPolicyFlight = (async () => {
    try {
      const data = await request(factory, ref, "GET", "/status", null, TIMEOUT_MS);
      const read = readParentPolicy(data?.policy);
      if (!read) {
        factory.parentPolicyError = "the parent answered without a usable policy";
        return;
      }
      if (JSON.stringify(factory.store.state.parent_policy) !== JSON.stringify(read)) {
        factory.store.state.parent_policy = read;
        await factory.store.saveState();
      }
      factory.parentPolicyError = "";
    } catch (error) {
      factory.parentPolicyError = error.message;
    } finally {
      factory.parentPolicyFlight = null;
    }
  })();
  return factory.parentPolicyFlight;
}
