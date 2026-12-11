// Run and end-to-end times from the ledger CSVs. Quartiles match Python
// statistics.quantiles with n=4 and method inclusive (R type 7). The page
// formats the minutes this returns.

const FIELD_NOTE = /^(priority|after|tier|effort|risk|safety) .* → /;
const WAIT = ["queued", "ready", "plan_review", "review", "approved"];
const STAGE_ORDER = ["triage", "plan", "build", "review", "check"];
const DEF_STAGE = {
  triage: "triage", plan: "plan", build: "build", review: "review",
  integrate: "check", check_batch: "check",
  review_patch: "review", check_patch: "check", review_merge: "check", // stored def name
};
// Stages retired from the pipeline: old ledger rows for them are ignored.
const RETIRED = ["rebase", "land", "validate_landed", "land_merge"];
const OUTCOMES = ["failed", "interrupted", "cancelled"];

// The stage a run counts under: dispatch first, a stored merge is check, else the def.
export function stageOf(stage, def) {
  const raw = String(stage ?? "").trim() || DEF_STAGE[def] || def || "";
  return raw === "merge" ? "check" : raw; // stored stage id
}

// Inclusive quartiles. One value is q1, median and q3; an empty set is nulls.
export function quantiles(values) {
  if (!values.length) return { q1: null, median: null, q3: null };
  const data = [...values].sort((a, b) => a - b);
  if (data.length === 1) return { q1: data[0], median: data[0], q3: data[0] };
  const n = 4;
  const m = data.length - 1;
  const at = (i) => {
    const j = Math.floor((i * m) / n);
    const delta = (i * m) % n;
    return (data[j] * (n - delta) + data[j + 1] * delta) / n;
  };
  return { q1: at(1), median: at(2), q3: at(3) };
}

export function summary(values) {
  if (!values.length) return { n: 0, min: null, q1: null, median: null, q3: null, max: null };
  const { q1, median, q3 } = quantiles(values);
  return { n: values.length, min: Math.min(...values), q1, median, q3, max: Math.max(...values) };
}

function group(rows, key) {
  const map = new Map();
  for (const row of rows) {
    const id = row[key];
    if (!id) continue;
    const list = map.get(id);
    if (list) list.push(row);
    else map.set(id, [row]);
  }
  return map;
}

function inWindow(iso, now, hours) {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return false;
  const start = now - hours * 3600 * 1000;
  return at >= start && at <= now;
}

function minutesBetween(startIso, endIso) {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.max(0, (end - start) / 60000);
}

export function runStats(dispatchRows, runRows, now, hours) {
  const dispatchById = new Map();
  for (const row of dispatchRows) {
    if (row.run_id) dispatchById.set(row.run_id, row);
  }
  const byStage = new Map();
  for (const rows of group(runRows, "run_id").values()) {
    const last = rows[rows.length - 1];
    if (!last || last.status === "running" || !inWindow(last.at, now, hours)) continue;
    const first = rows.find((row) => row.status === "running") ?? rows[0];
    const disp = dispatchById.get(last.run_id);
    const stage = stageOf(disp?.stage, last.def || first.def);
    if (!stage || RETIRED.includes(stage)) continue;
    const bucket = byStage.get(stage) ?? { durations: [], failed: 0, interrupted: 0, cancelled: 0 };
    if (last.status === "succeeded") bucket.durations.push(minutesBetween(first.at, last.at));
    else if (OUTCOMES.includes(last.status)) bucket[last.status] += 1;
    byStage.set(stage, bucket);
  }
  const extra = [...byStage.keys()].filter((stage) => !STAGE_ORDER.includes(stage)).sort();
  return [...STAGE_ORDER, ...extra].filter((stage) => byStage.has(stage)).map((stage) => {
    const bucket = byStage.get(stage);
    return { stage, ...summary(bucket.durations), failed: bucket.failed, interrupted: bucket.interrupted, cancelled: bucket.cancelled };
  });
}

function latestDone(rows) {
  let found = null;
  for (const row of rows) {
    if (!FIELD_NOTE.test(row.note ?? "") && row.to === "done") found = row;
  }
  return found;
}

function waitSamples(rows, landAt) {
  const cutoff = Date.parse(landAt);
  let state = null;
  let start = null;
  const totals = {};
  const entered = new Set();
  const close = (at) => {
    if (WAIT.includes(state) && start != null) {
      totals[state] = (totals[state] ?? 0) + minutesBetween(start, at);
    }
  };
  for (const row of rows) {
    if (Date.parse(row.at) > cutoff) break;
    if (FIELD_NOTE.test(row.note ?? "")) continue;
    close(row.at);
    state = row.to;
    start = row.at;
    if (WAIT.includes(state)) entered.add(state);
  }
  close(landAt);
  return { totals, entered };
}

export function e2eStats(historyRows, now, hours) {
  const buckets = [0, 0, 0, 0, 0, 0];
  const span = hours * 3600 * 1000;
  const size = span / 6;
  const filed = [];
  const waits = Object.fromEntries(WAIT.map((key) => [key, []]));
  const entered = Object.fromEntries(WAIT.map((key) => [key, 0]));
  for (const rows of group(historyRows, "issue").values()) {
    const done = latestDone(rows);
    if (!done || !inWindow(done.at, now, hours)) continue;
    const age = now - Date.parse(done.at);
    const slot = age >= span ? 5 : Math.min(5, Math.floor(age / size));
    buckets[slot] += 1;
    filed.push(minutesBetween(rows[0].at, done.at));
    const sample = waitSamples(rows, done.at);
    for (const key of WAIT) {
      if (!sample.entered.has(key)) continue;
      entered[key] += 1;
      waits[key].push(sample.totals[key] ?? 0);
    }
  }
  const rows = [{ key: "filed", ...summary(filed) }];
  for (const key of WAIT) {
    if (!entered[key]) continue;
    rows.push({ key, ...summary(waits[key]) });
  }
  return { landed: filed.length, buckets, rows };
}

export function buildStats({ history = [], runs = [], dispatch = [] }, { now = Date.now(), hours = 24 } = {}) {
  const windowHours = Number.isFinite(hours) && hours > 0 ? hours : 24;
  return {
    hours: windowHours,
    runs: runStats(dispatch, runs, now, windowHours),
    e2e: e2eStats(history, now, windowHours),
  };
}
