// The readings every agent stage gets: per provider, what the capacity def
// read, plus out_of_quota and the spend counted from the run journals.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { RunsReader } from "../workspace/index.mjs";
import { journalPrompts, readSpend, sumSpend } from "./spend.mjs";
import { capacityExhausted, probeQuota, readingsArg, settleQuotaProbe, settleUsage, usage, usageAllows, OUT_OF_QUOTA_MS } from "./usage.mjs";

const NOW = Date.parse("2026-11-27T15:00:00Z");
const MINUTE = 60000;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

// One run journal: a run of `def` with prompts [backend, start, minutes, status].
function events(runId, def, prompts, source = "factory.jh") {
  const out = [{ type: "RUN_START", def, source, ts: iso(prompts[0]?.[1] ?? NOW), run_id: runId }];
  prompts.forEach(([backend, start, minutes, status = 0], index) => {
    const step = `${runId}:1:${index}`;
    out.push({ type: "PROMPT_START", ts: iso(start), step_id: step, backend });
    out.push({ type: "PROMPT_END", ts: iso(start + minutes * MINUTE), step_id: step, backend, status });
  });
  return out;
}

function runsDir(journals) {
  const dir = mkdtempSync(join(tmpdir(), "spend-runs-"));
  journals.forEach((lines, index) => {
    const day = lines[0].ts.slice(0, 10);
    const run = join(dir, day, `10-00-0${index}-factory.jh`);
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, "run_summary.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  });
  return dir;
}

test("spend is prompt minutes per provider and stage, today and over the last 7 days", () => {
  const dir = runsDir([
    events("b1", "build", [["claude", NOW - 2 * 60 * MINUTE, 30], ["claude", NOW - 60 * MINUTE, 12.5]]),
    events("b2", "build", [["claude", NOW - 3 * 24 * 60 * MINUTE, 40]]),
    events("r1", "review", [["cursor", NOW - 30 * MINUTE, 5]]),
    events("a1", "docs_parity", [["claude", NOW - 20 * MINUTE, 7]]),
    events("old", "build", [["claude", NOW - 8 * 24 * 60 * MINUTE, 99]]),
    // An agent's nested `jaiph run` writes its own journal: not counted.
    events("b1", "main", [["claude", NOW - 10 * MINUTE, 50]], "other.jh"),
  ]);
  assert.deepEqual(readSpend(dir, NOW), {
    claude: { build: { today: 42.5, week: 82.5 }, docs_parity: { today: 7, week: 7 } },
    cursor: { review: { today: 5, week: 5 } },
  });
});

test("a prompt that never ended is not spend, and today starts at 00:00 UTC", () => {
  const lines = events("t1", "triage", [["claude", NOW - 16 * 60 * MINUTE, 2]]);
  lines.push({ type: "PROMPT_START", ts: iso(NOW - MINUTE), step_id: "open", backend: "claude" });
  assert.deepEqual(sumSpend(journalPrompts(lines.map((line) => JSON.stringify(line)).join("\n")), NOW), { claude: { triage: { today: 0, week: 2 } } });
});

function fakeFactory({ dir, tiers = { deep: "claude:opus", quick: "claude:sonnet" }, issues = [], keys = {} } = {}) {
  const state = {
    usage: { at: iso(NOW - MINUTE), ok: true, why: "", tiers, readings: { claude: { logged_in: true, quota: { session: 40, week: 60 }, session_resets: "6pm" }, cursor: { logged_in: true, quota: {} } } },
    active: [],
  };
  return {
    config: { runsDir: dir ?? mkdtempSync(join(tmpdir(), "spend-empty-")) },
    policy: { usage_gate: true },
    store: { state, saveState() {}, getIssue: (id) => issues.find((issue) => issue.id === id) ?? null },
    runs: dir ? Object.assign(new RunsReader(dir), { keyForRunId: (runId) => keys[runId] ?? null }) : { keyForRunId: () => null },
  };
}

test("every provider's readings carry logged_in, quota, out_of_quota and spend", () => {
  const dir = runsDir([events("b1", "build", [["claude", NOW - 60 * MINUTE, 10]])]);
  const readings = JSON.parse(readingsArg(fakeFactory({ dir }), NOW));
  assert.deepEqual(readings, {
    claude: { logged_in: true, quota: { session: 40, week: 60 }, session_resets: "6pm", out_of_quota: false, spend: { build: { today: 10, week: 10 } } },
    cursor: { logged_in: true, quota: {}, out_of_quota: false, spend: {} },
  });
  const off = fakeFactory({ dir });
  off.policy.usage_gate = false;
  assert.equal(readingsArg(off, NOW), "", "with the gate off each tier takes its first agent");
});

test("a prompt that failed on a usage limit marks its provider out of quota and holds the gate", async () => {
  const dir = runsDir([events("b9", "build", [["claude", NOW - 10 * MINUTE, 3, 1]])]);
  const issue = { id: "I-0009", runs: [{ run_id: "b9" }] };
  const factory = fakeFactory({ dir, issues: [issue], keys: { b9: "2026-11-27~10-00-00-factory.jh" } });
  await capacityExhausted(factory, "build of I-0009 stopped on a usage limit; reading capacity again", NOW);
  assert.ok(factory.store.state.out_of_quota.claude);
  assert.equal(JSON.parse(readingsArg(factory, NOW)).claude.out_of_quota, true);
  assert.equal(JSON.parse(readingsArg(factory, NOW)).cursor.out_of_quota, false);
  // A fresh reading that still picks Claude does not open the gate.
  factory.store.state.usage = { ...factory.store.state.usage, at: iso(NOW), ok: true, stale: false };
  const held = usage(factory, NOW);
  assert.equal(held.state, "holding");
  assert.equal(held.last.why, "Claude is out of quota");
  // One that moved the work to Cursor does.
  factory.store.state.usage.tiers = { deep: "cursor:grok-4.7", quick: "cursor:grok-4.6" };
  assert.equal(usage(factory, NOW).state, "open");
  factory.store.state.usage.tiers = { deep: "claude:opus" };
  factory.store.state.usage.at = iso(NOW + OUT_OF_QUOTA_MS);
  assert.equal(usage(factory, NOW + OUT_OF_QUOTA_MS).state, "holding", "time alone does not end the mark");
});

test("a provider out of quota empties only the tiers it was chosen for; the others keep working", async () => {
  const dir = runsDir([events("c9", "build", [["cursor", NOW - 10 * MINUTE, 3, 1]])]);
  const issue = { id: "I-0505", runs: [{ run_id: "c9" }] };
  const factory = fakeFactory({ dir, issues: [issue], keys: { c9: "2026-11-27~10-00-00-factory.jh" } });
  await capacityExhausted(factory, "build of I-0505 stopped on a usage limit; reading capacity again", NOW);
  assert.ok(factory.store.state.out_of_quota.cursor);
  // The next reading still picks Cursor for deep work: it cannot see the failed prompt.
  factory.store.state.usage = { ...factory.store.state.usage, at: iso(NOW), ok: true, stale: false, why: "", tiers: { deep: "cursor:grok-4.7", quick: "claude:sonnet" } };
  const open = usage(factory, NOW);
  assert.equal(open.state, "open", "quick work goes on");
  assert.deepEqual(open.last.tiers, { deep: "", quick: "claude:sonnet" }, "the status no longer names Cursor for deep work");
  assert.equal(open.last.why, "Cursor is out of quota");
  assert.equal(factory.store.state.usage.tiers.deep, "cursor:grok-4.7", "the stored reading is left as read");
});

test("a provider out of quota is probed with one ping, which ends the mark or renews it", async () => {
  const factory = fakeFactory();
  const sent = [];
  Object.assign(factory, {
    needsDef: () => true,
    log() {},
    async dispatch(def, args, link) {
      sent.push({ def, args, link });
      factory.store.state.active.push({ def, ...link });
    },
  });
  factory.store.state.out_of_quota = { cursor: iso(NOW) };
  await probeQuota(factory, NOW + OUT_OF_QUOTA_MS - MINUTE);
  assert.equal(sent.length, 0, "not before OUT_OF_QUOTA_MS");
  await probeQuota(factory, NOW + OUT_OF_QUOTA_MS);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].def, "agent_ping");
  assert.equal(sent[0].link.probe, "cursor");
  const readings = JSON.parse(sent[0].args.readings);
  assert.deepEqual([readings.cursor.out_of_quota, readings.claude.out_of_quota], [false, true], "the ping is steered to the provider it probes");
  await probeQuota(factory, NOW + 2 * OUT_OF_QUOTA_MS);
  assert.equal(sent.length, 1, "one probe at a time");

  await settleQuotaProbe(factory, { probe: "cursor" }, "failed", "cursor: You've hit your usage limit");
  assert.ok(Date.parse(factory.store.state.out_of_quota.cursor) > NOW, "a usage limit renews the mark");
  await settleQuotaProbe(factory, { probe: "cursor" }, "succeeded", "");
  assert.equal(factory.store.state.out_of_quota.cursor, undefined, "an answer ends it");
});

test("a stage that refused for want of capacity ran no prompt, so nothing is marked", async () => {
  const dir = runsDir([events("b8", "build", [])]);
  const issue = { id: "I-0008", runs: [{ run_id: "b8" }] };
  const factory = fakeFactory({ dir, issues: [issue], keys: { b8: "2026-11-27~10-00-00-factory.jh" } });
  await capacityExhausted(factory, "build of I-0008 stopped on a usage limit; reading capacity again", NOW);
  assert.equal(factory.store.state.out_of_quota, undefined);
  assert.equal(factory.store.state.usage.ok, false, "but the gate holds and reads capacity again");
});

test("a capacity check a restart interrupted holds the gate but checks again at once; one that failed waits", async () => {
  for (const [status, again] of [["interrupted", true], ["cancelled", true], ["failed", false]]) {
    const factory = fakeFactory();
    const probes = [];
    Object.assign(factory, {
      usage: (now) => usage(factory, now),
      refreshUsage: async () => {},
      needsDef: () => true,
      log: () => {},
      workers: { agentCredentials: () => [] },
      dispatch: async (def) => probes.push(def),
    });
    await settleUsage(factory, null, status, status === "failed" ? "the capacity script exited 1" : "The worker no longer knows this run.");
    assert.equal(factory.store.state.usage.ok, false, `${status}: the gate fails closed`);
    assert.equal(await usageAllows(factory, Date.now() + 1000), false);
    assert.deepEqual(probes, again ? ["capacity"] : [], `${status}: ${again ? "checked again at once" : "checked again on the usual clock"}`);
  }
});
