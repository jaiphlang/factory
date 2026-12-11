// The improvement audit's pre-pass. Pure over what it is given: run
// journals (the runs directory and the archive, including a compressed day),
// and the ledger: its logs and issues from the store on the host, or its
// history.csv, runs.csv and issue files when run as a program. Missing inputs
// are skipped. The text it returns has secrets masked (core/redact.mjs). Nothing
// here calls an agent, and the text is data for one, never instructions.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { parseCsv } from "../core/csv.mjs";
import { redactSecrets } from "../core/redact.mjs";
import { hasRuns, readRuns } from "./improvement-journals.mjs";

const TOP = 8;
const EXAMPLES = 3;

const clip = (text, max = 160) => {
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

const stamp = (value) => {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : null;
};

function remember(list, value) {
  if (value && list.length < EXAMPLES && !list.includes(value)) list.push(value);
}

function bucket(map, key, make) {
  const item = map.get(key) ?? make();
  item.count += 1;
  map.set(key, item);
  return item;
}

function ranked(map, weight = (item) => item.count) {
  return [...map.values()].sort((a, b) => weight(b) - weight(a) || String(a.sort).localeCompare(String(b.sort))).slice(0, TOP);
}

function readIssues(dir) {
  const issues = [];
  let names = [];
  try {
    names = readdirSync(join(dir, "issues"));
  } catch {
    return issues;
  }
  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    let text = "";
    try {
      text = readFileSync(join(dir, "issues", name), "utf8").slice(0, 256_000);
    } catch {
      continue;
    }
    const end = text.indexOf("\n---", 3);
    if (!text.startsWith("---\n") || end === -1) continue;
    const issue = { messages: [] };
    for (const line of text.slice(4, end).split("\n")) {
      const at = line.indexOf(": ");
      if (at === -1) continue;
      try {
        issue[line.slice(0, at)] = JSON.parse(line.slice(at + 2));
      } catch {
        // A header line that is not JSON is ignored.
      }
    }
    if (!issue.id) continue;
    // The request is a section, not a header field. Sync issues list files there.
    const request = text.match(/<!-- factory:section request -->\n([\s\S]*?)(?=\n<!-- factory:|$)/);
    if (request) issue.body = request[1].trim();
    for (const match of text.matchAll(/<!-- factory:message (\{.*?\}) -->\n([\s\S]*?)(?=\n<!-- factory:|$)/g)) {
      try {
        const meta = JSON.parse(match[1]);
        issue.messages.push({ ...meta, text: match[2].trim() });
      } catch {
        // A message marker that is not JSON is not a note.
      }
    }
    issues.push(issue);
  }
  return issues;
}

function readTable(dir, name) {
  try {
    return parseCsv(readFileSync(join(dir, name), "utf8"));
  } catch {
    return [];
  }
}

function inWindow(row, since, until) {
  const at = stamp(row.at);
  return at != null && at >= since && at <= until;
}

function pickLedger(dirs) {
  for (const dir of dirs) {
    if (dir && (existsSync(join(dir, "history.csv")) || existsSync(join(dir, "issues")))) return dir;
  }
  return "";
}

// The ledger's logs and issues from a folder of its files, or null.
function ledgerFromDirs(dirs) {
  const dir = pickLedger(dirs);
  if (!dir) return null;
  return { history: readTable(dir, "history.csv"), runs: readTable(dir, "runs.csv"), issues: readIssues(dir) };
}

// The same from the store, which holds the conversation as `thread`.
export async function ledgerFromStore(store) {
  return {
    history: await store.logRows("history"),
    runs: await store.logRows("runs"),
    issues: store.listIssues().map((issue) => ({ ...issue, messages: issue.thread ?? [] })),
  };
}

// `now` is milliseconds or a timestamp. `days` outside 1..366 falls back to 7.
// `ledger` ({ history, runs, issues }) is used as given; without it the
// ledger is read from the first of `ledgerDirs` that has one.
export function buildDigest({ runsDirs = [], archiveDirs = [], ledgerDirs = [], ledger: given = null, now = Date.now(), days = 7 } = {}) {
  const windowDays = Number.isInteger(days) && days >= 1 && days <= 366 ? days : 7;
  const until = typeof now === "number" ? now : stamp(now) ?? Date.now();
  const since = until - windowDays * 86400000;
  const ledger = given ?? ledgerFromDirs(ledgerDirs);
  const missing = [];
  if (!hasRuns(runsDirs)) missing.push("runs");
  if (!hasRuns(archiveDirs)) missing.push("archive");
  if (!ledger) missing.push("ledger");

  const seen = new Set();
  const runs = [];
  for (const run of [...readRuns(runsDirs, since, until), ...readRuns(archiveDirs, since, until)]) {
    if (seen.has(run.run)) continue;
    seen.add(run.run);
    runs.push(run);
  }

  const history = ledger ? ledger.history.filter((row) => inWindow(row, since, until)) : [];
  const runRows = ledger ? ledger.runs.filter((row) => inWindow(row, since, until) || seen.has(row.run_id)) : [];
  const issueByRun = new Map(runRows.map((row) => [row.run_id, row.issue]));
  const issues = ledger ? ledger.issues : [];
  const touched = new Set([...history.map((row) => row.issue), ...runRows.map((row) => row.issue)].filter(Boolean));

  const failures = new Map();
  const byDef = new Map();
  const byStage = new Map();
  const recovery = new Map();
  const conflicts = new Map();
  for (const run of runs) {
    for (const signature of run.failures) {
      remember(bucket(failures, signature, () => ({ sort: signature, signature, count: 0, runs: [] })).runs, run.run);
    }
    const def = byDef.get(run.def) ?? { sort: run.def, def: run.def, wall_ms: 0, agent_ms: 0, runs: 0, examples: [] };
    def.wall_ms += run.wall;
    def.agent_ms += run.agent;
    def.runs += 1;
    remember(def.examples, run.run);
    byDef.set(run.def, def);
    for (const stage of run.stages) {
      const item = byStage.get(stage.stage) ?? { sort: stage.stage, stage: stage.stage, wall_ms: 0, agent_ms: 0, runs: 0, examples: [] };
      item.wall_ms += stage.wall;
      item.agent_ms += stage.agent;
      if (!item.examples.includes(run.run)) item.runs += 1;
      remember(item.examples, run.run);
      byStage.set(stage.stage, item);
    }
    if (run.repairs) {
      const item = recovery.get("repair") ?? { sort: "repair", kind: "repair", count: 0, runs: [] };
      item.count += run.repairs;
      remember(item.runs, run.run);
      recovery.set("repair", item);
    }
    for (const file of new Set(run.conflicts)) remember(bucket(conflicts, file, () => ({ sort: file, file, count: 0, runs: [] })).runs, run.run);
  }

  const reviews = new Map();
  const watchdog = new Map();
  const landings = new Map();
  for (const issue of issues) {
    if (!touched.has(issue.id)) continue;
    for (const message of issue.messages) {
      if (!["requested changes", "rejected", "review rejected"].includes(message.kind) || !message.text) continue;
      const note = clip(message.text, 120);
      const item = bucket(reviews, note, () => ({ sort: note, note, count: 0, runs: [], issues: [] }));
      remember(item.issues, issue.id);
    }
    if (issue.type === "sync") {
      for (const line of String(issue.body ?? "").split("\n")) {
        const file = /^- ([\w.@/+-]+)$/.exec(line)?.[1];
        if (!file || !(file.includes("/") || file.includes("."))) continue;
        const run = runRows.find((row) => row.issue === issue.id)?.run_id ?? "";
        remember(bucket(conflicts, file, () => ({ sort: file, file, count: 0, runs: [] })).runs, run);
      }
    }
  }
  for (const row of history) {
    const note = clip(row.note, 120);
    const by = String(row.by ?? "");
    if (by === "watchdog" || by === "doctor" || /\b(killed|timeout|stalled|overtime)\b/i.test(note)) {
      const kind = clip(`${by || "watchdog"}: ${note}`, 120);
      const item = bucket(watchdog, kind, () => ({ sort: kind, kind, count: 0, runs: [], issues: [] }));
      remember(item.issues, row.issue);
    }
    const landing = row.from === "landing" || row.from === "approved" || /\bland/i.test(note);
    if (landing && /refus/i.test(note)) {
      const item = bucket(landings, note, () => ({ sort: note, reason: note, count: 0, runs: [], issues: [] }));
      remember(item.issues, row.issue);
    }
  }
  for (const row of runRows) {
    if (!["land", "land_merge"].includes(row.def) || !["failed", "refused"].includes(row.status)) continue;
    const reason = clip(`${row.def} ${row.status}`, 120);
    const item = bucket(landings, reason, () => ({ sort: reason, reason, count: 0, runs: [], issues: [] }));
    remember(item.runs, row.run_id);
    remember(item.issues, row.issue);
  }

  const attempts = issues.filter((issue) => touched.has(issue.id) && Number(issue.attempts) > 0);
  const fixes = issues.filter((issue) => touched.has(issue.id) && Number(issue.review_fixes) > 0);
  if (attempts.length) recovery.set("attempts", { sort: "attempts", kind: "attempts", count: attempts.reduce((sum, issue) => sum + Number(issue.attempts), 0), runs: [], issues: attempts.slice(0, EXAMPLES).map((issue) => issue.id) });
  if (fixes.length) recovery.set("review-fixes", { sort: "review-fixes", kind: "review-fixes", count: fixes.reduce((sum, issue) => sum + Number(issue.review_fixes), 0), runs: [], issues: fixes.slice(0, EXAMPLES).map((issue) => issue.id) });

  const predictions = issues.filter((issue) => touched.has(issue.id)).map((issue) => ({
    issue: issue.id,
    safety: issue.safety ?? "",
    tier: issue.tier ?? "",
    effort: issue.effort ?? "",
    outcome: issue.state ?? "",
    run: runRows.find((row) => row.issue === issue.id)?.run_id ?? "",
  })).sort((a, b) => (a.outcome === "done") - (b.outcome === "done") || String(a.issue).localeCompare(String(b.issue))).slice(0, TOP);

  const untrusted = issues.filter((issue) => touched.has(issue.id) && (issue.untrusted || issue.external?.trusted === false)).map((issue) => issue.id).sort().slice(0, TOP);

  const drop = ({ sort, ...item }) => item;
  const data = {
    window_days: windowDays,
    since: new Date(since).toISOString(),
    until: new Date(until).toISOString(),
    missing,
    counts: { runs: runs.length, failed: runs.filter((run) => run.failed).length, succeeded: runs.filter((run) => !run.failed).length },
    failures: ranked(failures).map(drop),
    time: { by_def: ranked(byDef, (item) => item.wall_ms).map(drop), by_stage: ranked(byStage, (item) => item.wall_ms).map(drop) },
    recovery: ranked(recovery).map(drop),
    conflicts: ranked(conflicts).filter((item) => item.count >= 2).map(drop),
    reviews: ranked(reviews).filter((item) => item.count >= 2).map(drop),
    watchdog: ranked(watchdog).map(drop),
    landings: ranked(landings).map(drop),
    predictions,
    untrusted_issues: untrusted,
  };
  // Each string on its own. Redacting the JSON text would let a secret
  // run on into the next field, because the masker reads to the next space.
  return redactValue(data);
}

// The improvement audit's digest, built here, where the runs, the archive and
// the ledger are, and handed to the agent with the handoff files: a local
// agent container mounts none of them (workers/seed.mjs). The audit reads
// /handoff/audit/digest.json when it is there (flows/schedules/
// improvement_audit.jh). `window` is the audit's days, "" for 7. `ledger` is
// the store, or a folder of ledger files.
export async function handOffAuditDigest(config, ledger, window, now = Date.now()) {
  const days = Number.parseInt(window, 10);
  const source = typeof ledger === "string" ? { ledgerDirs: [ledger] } : { ledger: await ledgerFromStore(ledger) };
  const digest = buildDigest({ runsDirs: [config.runsDir], archiveDirs: [config.archiveDir], ...source, days: days > 0 ? days : 7, now });
  const dir = join(config.handoffDir, "audit");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "digest.json"), `${JSON.stringify(digest)}\n`);
  return digest;
}

function redactValue(value) {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactValue(item)]));
  return value;
}

function flags(name) {
  const values = [];
  for (let index = 2; index < process.argv.length; index += 1) {
    if (process.argv[index] === name) values.push(process.argv[index + 1] ?? "");
  }
  return values.filter((value) => value !== "");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const days = Number(flags("--days")[0] ?? 7);
  const now = flags("--now")[0];
  const digest = buildDigest({
    runsDirs: flags("--runs"),
    archiveDirs: flags("--archive"),
    ledgerDirs: flags("--ledger"),
    days: Number.isInteger(days) ? days : 7,
    ...(now ? { now } : {}),
  });
  const text = `${JSON.stringify(digest)}\n`;
  const out = flags("--out")[0];
  if (out) writeFileSync(out, text);
  process.stdout.write(text);
}
