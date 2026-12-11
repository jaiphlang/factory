// Policy names factory.json used before auto_land. This release still reads
// an old name when the new one is absent, and the new name wins when both
// are set. A later release stops reading the old names.

// A third entry converts the value: risk_threshold T (risk above T waited)
// is min_safety 11 - T (safety below it waits), on safety's reverse scale.
// A value that is not a whole number is passed on for validation to refuse.
const fromRisk = (value) => (Number.isInteger(value) ? 11 - value : value);
export const POLICY_RENAMES = [
  ["auto_merge", "auto_land"],
  ["auto_merge_max_lines", "auto_land_max_lines"],
  ["merge_batch", "check_batch"],
  ["risk_threshold", "min_safety", fromRisk],
];

// Older files set plan_approval; it becomes the minimum it stood for.
const LEGACY_APPROVAL = { always: 11, risky: 8, never: 1 };

// usage_threshold moved into the workflows (agents.jh) and is ignored.
// proposals chose which audit findings skipped acceptance; every new issue
// now goes to triage, so it is ignored too, as is build_floor_percent (max_agents).
// Nothing ships by itself any more: auto_update and max_drift_minutes are ignored.
// max_parallel_checks is ignored too: Build runs no full check, so nothing waits for one.
export function migratePolicy(policy = {}) {
  const { plan_approval: legacy, usage_threshold: _threshold, proposals: _proposals, build_floor_percent: _floor, auto_update: _auto, max_drift_minutes: _drift, max_parallel_checks: _checks, ...rest } = policy;
  if (rest.min_safety === undefined && rest.risk_threshold === undefined && legacy in LEGACY_APPROVAL) rest.min_safety = LEGACY_APPROVAL[legacy];
  return adoptPolicyKeys(rest).policy;
}

// Copies an old key onto its new name when the new name is absent, then
// drops every old key. `used` is the old keys whose value was taken.
export function adoptPolicyKeys(policy) {
  const next = { ...policy };
  const used = [];
  for (const [oldKey, newKey, convert = (value) => value] of POLICY_RENAMES) {
    if (!Object.hasOwn(next, oldKey)) continue;
    if (!Object.hasOwn(next, newKey)) {
      next[newKey] = convert(next[oldKey]);
      used.push(oldKey);
    }
    delete next[oldKey];
  }
  return { policy: next, used };
}

// One start-log sentence when a file is still using an old name. Empty when
// every set value is already under its new name.
export function policyKeyNote(policy) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return "";
  const { used } = adoptPolicyKeys(policy);
  if (!used.length) return "";
  const bits = used.map((oldKey) => {
    const [, newKey, convert] = POLICY_RENAMES.find(([key]) => key === oldKey);
    return `policy.${oldKey}, read as policy.${newKey}${convert ? ` ${convert(policy[oldKey])}` : ""}`;
  });
  return `factory.json sets ${bits.join("; ")}; still read this release`;
}
