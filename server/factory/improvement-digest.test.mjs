// The improvement audit's pre-pass: journals and the ledger become one
// redacted digest. No agent.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseCsv } from "../core/csv.mjs";
import { buildDigest, ledgerFromStore } from "./improvement-digest.mjs";
import { updateInPlace } from "../core/recipe.mjs";

const root = mkdtempSync(join(tmpdir(), "improvement-digest-"));
const runs = join(root, "runs");
const archive = join(root, "archive");
const ledger = join(root, "ledger");
const now = "2026-11-25T12:00:00Z";
const token = `ghp_${"Abcd1234Efgh5678"}`;
const secret = `GITHUB_TOKEN=${token}`;

after(() => rmSync(root, { recursive: true, force: true }));

function journal(runId, ts) {
  const events = [
    { type: "RUN_START", run_id: runId, def: "build", source: "factory.jh", ts },
    { type: "STEP_START", id: "s1", depth: 1, kind: "script", name: "run_check", ts },
    { type: "STEP_END", id: "s1", depth: 1, kind: "script", name: "run_check", status: 1, elapsed_ms: 40, ts, message: `check failed ${secret}` },
    { type: "LOG", ts, message: "conflicts in: src/app.js" },
    { type: "LOG", ts, message: "Check failed; asking the builder to repair." },
    { type: "STEP_END", id: "root", depth: 0, kind: "def", name: "build", status: 1, elapsed_ms: 80, ts },
  ];
  return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

function writeJournal(dir, date, name, runId, ts) {
  const path = join(dir, date, name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "run_summary.jsonl"), journal(runId, ts));
}

test("the digest names a repeated failure and a conflict hot spot, and redacts a secret", async () => {
  writeJournal(runs, "2026-11-24", "one", "run-fail-1", "2026-11-24T10:00:00Z");
  writeJournal(join(archive, "runs"), "2026-11-24", "two", "run-fail-2", "2026-11-24T11:00:00Z");
  execFileSync("tar", ["-czf", join(archive, "runs", "2026-11-24.tar.gz"), "-C", join(archive, "runs"), "2026-11-24"]);
  rmSync(join(archive, "runs", "2026-11-24"), { recursive: true });
  // A date directory that is a symlink is not read, so the first run is not counted twice.
  symlinkSync(join(runs, "2026-11-24"), join(runs, "2026-11-23"));
  writeJournal(runs, "2020-01-02", "old", "run-old", "2020-01-02T10:00:00Z");

  mkdirSync(join(ledger, "issues"), { recursive: true });
  writeFileSync(join(ledger, "issues", "I-0007.md"), `---
id: "I-0007"
state: "attention"
untrusted: "octocat"
safety: 3
tier: "deep"
effort: "high"
attempts: 3
type: "sync"
---

# I-0007: Seed

<!-- factory:section request -->
both changed these files

- src/sync.js

<!-- factory:message {"at":"2026-11-24T11:00:00Z","by":"human","kind":"requested changes"} -->
Name the file in the prompt.

<!-- factory:message {"at":"2026-11-24T12:00:00Z","by":"agent","kind":"review rejected"} -->
Name the file in the prompt.
`);
  writeFileSync(join(ledger, "issues", "I-0008.md"), `---
id: "I-0008"
state: "attention"
type: "sync"
---

# I-0008: Seed again

<!-- factory:section request -->
- src/sync.js
`);
  writeFileSync(join(ledger, "history.csv"), [
    "at,issue,from,to,by,note",
    "2026-11-24T10:00:00Z,I-0007,,queued,human,created",
    "2026-11-24T10:05:00Z,I-0008,,queued,human,created",
    "2026-11-24T13:00:00Z,I-0007,landing,attention,factory,landing refused: patch refused after review",
    "2026-11-24T13:01:00Z,I-0007,building,attention,watchdog,killed: stalled past the limit",
  ].join("\n") + "\n");
  writeFileSync(join(ledger, "runs.csv"), [
    "at,issue,run_id,def,status",
    "2026-11-24T10:00:00Z,I-0007,run-fail-1,build,failed",
    "2026-11-24T13:02:00Z,I-0007,land-1,land,refused",
  ].join("\n") + "\n");

  const digest = buildDigest({ runsDirs: [runs], archiveDirs: [archive], ledgerDirs: [ledger], now, days: 7 });
  const text = JSON.stringify(digest);
  assert.equal(text.includes(token), false);
  assert.match(text, /\[redacted\]/);
  assert.equal(digest.missing.length, 0);
  assert.equal(digest.counts.runs, 2);
  assert.equal(digest.counts.failed, 2);
  const failure = digest.failures.find((item) => /script run_check exit 1/.test(item.signature));
  assert.ok(failure, text);
  assert.ok(failure.count >= 2);
  assert.deepEqual(failure.runs, ["run-fail-1", "run-fail-2"]);
  const hot = digest.conflicts.find((item) => item.file === "src/app.js");
  assert.ok(hot);
  assert.ok(hot.count >= 2);
  assert.deepEqual(hot.runs, ["run-fail-1", "run-fail-2"]);
  const synced = digest.conflicts.find((item) => item.file === "src/sync.js");
  assert.ok(synced && synced.count >= 2, text);
  assert.equal(text.includes("run-old"), false);
  assert.deepEqual(digest.untrusted_issues, ["I-0007"]);
  assert.equal(digest.recovery.find((item) => item.kind === "repair").count, 2);
  assert.ok(digest.reviews.some((item) => item.note === "Name the file in the prompt." && item.count >= 2));
  assert.ok(digest.watchdog.some((item) => /killed/.test(item.kind)));
  assert.ok(digest.landings.some((item) => /refus/.test(item.reason)));
  assert.equal(digest.predictions[0].issue, "I-0007");
  assert.equal(digest.predictions[0].tier, "deep");
  assert.equal(digest.time.by_def[0].def, "build");
  assert.ok(digest.time.by_def[0].wall_ms >= 80);

  // On the host the ledger comes from the store, which keeps messages as `thread`.
  const fromFiles = buildDigest({ runsDirs: [runs], archiveDirs: [archive], ledgerDirs: [ledger], now, days: 7, ledger: null });
  const store = {
    update(ref, recipe, options) { const target = updateInPlace((id) => this.getIssue?.(id), ref, recipe, options); this.saveIssue?.(target); return target; },
    draft(ref) { return typeof ref === "string" ? this.getIssue?.(ref) : ref; },
    logRows: (name) => parseCsv(readFileSync(join(ledger, `${name}.csv`), "utf8")),
    listIssues: () => [
      { id: "I-0007", state: "attention", type: "sync", tier: "deep", safety: 4, attempts: 2, external: { trusted: false }, body: "both changed these files\n\n- src/sync.js", thread: [
        { at: "2026-11-24T11:00:00Z", by: "human", kind: "requested changes", text: "Name the file in the prompt." },
        { at: "2026-11-24T12:00:00Z", by: "agent", kind: "review rejected", text: "Name the file in the prompt." },
      ] },
      { id: "I-0008", state: "attention", type: "sync", body: "- src/sync.js", thread: [] },
    ],
  };
  const fromStore = buildDigest({ runsDirs: [runs], archiveDirs: [archive], ledger: await ledgerFromStore(store), now, days: 7 });
  assert.deepEqual(fromStore.reviews, fromFiles.reviews);
  assert.deepEqual(fromStore.conflicts, fromFiles.conflicts);
  assert.deepEqual(fromStore.watchdog, fromFiles.watchdog);
  assert.deepEqual(fromStore.landings, fromFiles.landings);
  assert.deepEqual(fromStore.untrusted_issues, fromFiles.untrusted_issues);

  const narrow = buildDigest({ runsDirs: [runs], archiveDirs: [archive], ledgerDirs: [ledger], now, days: 1 });
  assert.equal(narrow.counts.runs, 0, "a run before the window is left out");

  const absent = buildDigest({ runsDirs: [join(root, "missing-runs")], archiveDirs: [join(root, "missing-archive")], ledgerDirs: [join(root, "missing-ledger")], now });
  assert.deepEqual(absent.missing, ["runs", "archive", "ledger"]);
  assert.equal(absent.counts.runs, 0);

  const out = join(root, "digest.json");
  const printed = execFileSync(process.execPath, [
    fileURLToPath(new URL("./improvement-digest.mjs", import.meta.url)),
    "--days", "7", "--now", now, "--runs", runs, "--archive", archive, "--ledger", ledger, "--out", out,
  ], { encoding: "utf8" });
  assert.equal(printed.includes(token), false);
  assert.match(printed, /\[redacted\]/);
  assert.equal(JSON.parse(readFileSync(out, "utf8")).counts.failed, 2);
});
