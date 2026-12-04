// The chaos run's fault plan: everything random comes from the seed, so the
// same seed and options replay the same faults. The plan is made up front,
// before any process starts; what the factories do with it depends on timing.
//
// Two kinds of decision:
//   - makePlan: per round, which issues are filed where, which commits land
//     on the origin, which factory is killed and when, which run a person
//     cancels, and when the ledger's database connections are cut. Cancels
//     and cuts are drawn by label (unit), so adding them left the rest of
//     every seed's plan as it was.
//   - decide / agentFault: per event that only happens while the run goes
//     (an agent call, a human retry), keyed by what the event is rather than
//     when it happens, so a replay makes the same call for the same event.

import { createHash } from "node:crypto";

export const DEFAULTS = {
  factories: 3,
  rounds: 5,
  roundSeconds: 20,
  drainSeconds: 240,
  issuesPerRound: 3,
  // Share of issues that edit the file every factory edits.
  conflictRate: 0.5,
  // Chance of a commit pushed straight to the origin in a round.
  commitRate: 0.6,
  // Chance, per round, that one factory is killed and started again.
  killRate: 0.5,
  // Chance, per round, that a person cancels a run in flight at one factory.
  cancelRate: 0.4,
  // Chance, per round, that every connection to the ledger's database is cut
  // (a Postgres ledger only; elsewhere it is skipped).
  dropRate: 0.5,
  // Per agent call.
  agent: { fail: 0.1, timeout: 0.04, slow: 0.1 },
  slowMs: 3000,
  timeoutMs: 8000,
  // How often the stand-in human retries an issue that needs attention.
  retries: 2,
  maxParallelBuilds: 2,
  maxRunsPerDay: 200,
};

// The file every factory edits; patches to it conflict.
export const SHARED_FILE = "SHARED.md";
export const NOTES_FILE = "NOTES.md";
// What a stage is doing when a kill fires. "landing" is the one that matters
// most and lasts the shortest, so it is the likeliest pick.
export const KILL_TRIGGERS = ["landing", "landing", "merging", "building", "reviewing", "triaging", "any"];
// The stage a person cancels a run in, so it races what settling that stage writes.
export const CANCEL_TRIGGERS = ["building", "reviewing", "landing", "merging", "triaging"];

// mulberry32: small, fast, and the same on every Node.
export function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A number in [0, 1) that depends only on the seed and the label.
export function unit(seed, label) {
  return parseInt(createHash("sha256").update(`${seed}:${label}`).digest("hex").slice(0, 8), 16) / 4294967296;
}

export const decide = (seed, label, chance) => unit(seed, label) < chance;

export function parseSeed(text) {
  const seed = Number(text);
  if (!Number.isInteger(seed) || seed < 1 || seed > 0xffffffff) throw new Error(`a seed is a whole number from 1 to ${0xffffffff}; got "${text}"`);
  return seed;
}

export const factoryNames = (count) => Array.from({ length: count }, (_, index) => `f${index + 1}`);

export function makePlan(seed, options = {}) {
  const settings = { ...DEFAULTS, ...options, agent: { ...DEFAULTS.agent, ...options.agent } };
  const next = random(seed);
  const pick = (list) => list[Math.floor(next() * list.length)];
  const names = factoryNames(settings.factories);
  const rounds = [];
  for (let round = 1; round <= settings.rounds; round += 1) {
    const issues = [];
    const count = 1 + Math.floor(next() * settings.issuesPerRound);
    for (let index = 1; index <= count; index += 1) {
      const factory = pick(names);
      const file = next() < settings.conflictRate ? SHARED_FILE : `${factory}.md`;
      issues.push({ factory, key: `${factory}-r${round}-${index}`, file });
    }
    const commits = [];
    if (next() < settings.commitRate) {
      commits.push({ key: `origin-r${round}`, file: next() < 0.5 ? SHARED_FILE : NOTES_FILE, atMs: Math.floor(next() * settings.roundSeconds * 600) });
    }
    const kills = [];
    if (next() < settings.killRate) {
      // A factory with work this round, so the stage it waits for can happen.
      const busy = [...new Set(issues.map((issue) => issue.factory))];
      kills.push({
        factory: pick(busy),
        trigger: pick(KILL_TRIGGERS),
        // If the trigger is not seen by then, the kill fires anyway.
        fallbackMs: Math.floor((0.3 + next() * 0.5) * settings.roundSeconds * 1000),
        downMs: 300 + Math.floor(next() * 2000),
      });
    }
    const busy = [...new Set(issues.map((issue) => issue.factory))];
    const choose = (list, label) => list[Math.floor(unit(seed, `${label}:r${round}`) * list.length)];
    const cancels = !decide(seed, `cancel:r${round}`, settings.cancelRate) ? [] : [{
      factory: choose(busy, "cancel-factory"),
      trigger: choose(CANCEL_TRIGGERS, "cancel-trigger"),
      // Not seen by then, the person does nothing.
      untilMs: Math.floor((0.5 + unit(seed, `cancel-until:r${round}`) * 0.4) * settings.roundSeconds * 1000),
    }];
    const drops = !decide(seed, `drop:r${round}`, settings.dropRate) ? [] : [{ atMs: Math.floor(unit(seed, `drop-at:r${round}`) * settings.roundSeconds * 800) }];
    rounds.push({ round, issues, commits, kills, cancels, drops });
  }
  return { seed, settings, factories: names, rounds };
}

// What the stand-in agent does on one call: "fail", "timeout", "slow" or ""
// (answer normally). `attempt` counts calls for the same factory, kind and key.
export function agentFault(seed, rates, { factory, kind, key, attempt }) {
  const roll = unit(seed, `agent:${factory}:${kind}:${key}:${attempt}`);
  if (roll < rates.fail) return "fail";
  if (roll < rates.fail + rates.timeout) return "timeout";
  if (roll < rates.fail + rates.timeout + rates.slow) return "slow";
  return "";
}

// One line per planned event, for the log and for checking a replay.
export function describePlan(plan) {
  const lines = [];
  for (const { round, issues, commits, kills, cancels = [], drops = [] } of plan.rounds) {
    const parts = [
      `${issues.length} issue(s): ${issues.map((issue) => `${issue.key}→${issue.file}`).join(", ")}`,
      ...commits.map((commit) => `origin commit ${commit.key}→${commit.file} at ${(commit.atMs / 1000).toFixed(1)}s`),
      ...kills.map((kill) => `kill ${kill.factory} while ${kill.trigger} (else at ${(kill.fallbackMs / 1000).toFixed(1)}s), down ${(kill.downMs / 1000).toFixed(1)}s`),
      ...cancels.map((cancel) => `a person cancels a run at ${cancel.factory} while ${cancel.trigger} (until ${(cancel.untilMs / 1000).toFixed(1)}s)`),
      ...drops.map((drop) => `cut the ledger's database connections at ${(drop.atMs / 1000).toFixed(1)}s (Postgres only)`),
    ];
    lines.push(`round ${round}: ${parts.join("; ")}`);
  }
  return lines;
}
