// Floor bottom panel: Usage, Run stats and End to end stats. Settings
// imports Usage (and Health and the score table) from here so it stays
// within the import cap.

import { api, attempt } from "../lib/api.js";
import { emptyState, h, tabAttrs, tabKeys } from "../lib/dom.js";
import { NO_FALLBACK, ago, chip, formatMinutes, noFallback } from "../lib/format.js";
import { hooks } from "../lib/state.js";

export { calibrationPanel } from "./calibration.js";
export { healthPanel } from "./health.js";

const TAB_KEY = "jaiph-floor-stats";
const TABS = [
  ["usage", "Usage"],
  ["runs", "Run stats"],
  ["e2e", "End to end stats"],
];
const STAGE_LABEL = {
  triage: "Triage", plan: "Plan", build: "Build", review: "Review",
  // Stored stage ids: check is Integrate; rebase and land are older runs.
  rebase: "Rebase (older)", check: "Integrate", land: "Landing (older)",
};
const WAIT_LABEL = {
  filed: "Filed to landed",
  queued: "Waiting for triage",
  ready: "Waiting to build",
  plan_review: "Waiting for plan approval",
  review: "Waiting for human review",
  reviewed: "Waiting for agent review (older)",
  approved: "Approved to landed",
};

export function floorStatsTab() {
  try {
    const saved = localStorage.getItem(TAB_KEY);
    if (TABS.some(([id]) => id === saved)) return saved;
  } catch { /* Storage can be blocked; Usage is the default. */ }
  return "usage";
}

function setTab(id) {
  try { localStorage.setItem(TAB_KEY, id); } catch { /* The choice lasts until reload. */ }
  hooks.refresh(true);
}

export function cellTone(value, { kind, column, median } = {}) {
  if (value == null || !Number.isFinite(value)) return "";
  if (kind === "wait") {
    if (value >= 240) return "stat-hot";
    if (value >= 60) return "stat-high";
    return "";
  }
  if (column === "median" || !(median > 0)) return "";
  if (value > 5 * median) return "stat-hot";
  if (value > 2 * median) return "stat-high";
  return "";
}

export function cellTitle(value, { kind, column, median } = {}) {
  const tone = cellTone(value, { kind, column, median });
  if (!tone) return "";
  if (kind === "wait") return value >= 240 ? "over 4h" : "over 1h";
  const who = kind === "run" ? "stage" : "row";
  return `${(value / median).toFixed(1)}x this ${who}'s median`;
}

function statCell(value, opts) {
  const tone = cellTone(value, opts);
  const title = cellTitle(value, opts);
  return h("td", { class: `num${tone ? ` ${tone}` : ""}`, ...(title ? { title } : {}) }, formatMinutes(value));
}

function outcomesOf(row) {
  const parts = [];
  if (row.failed) parts.push(`${row.failed} failed`);
  if (row.interrupted) parts.push(`${row.interrupted} interrupted`);
  if (row.cancelled) parts.push(`${row.cancelled} cancelled`);
  return parts.join(" · ");
}

function statsHead(tab) {
  return h("div", { class: "stats-tabs", role: "tablist", onkeydown: tabKeys }, TABS.map(([id, label]) =>
    id === tab
      ? h("h2", tabAttrs(true, "stats-panel"), label)
      : h("button", { ...tabAttrs(false, "stats-panel"), type: "button", class: "stats-tab muted", onclick: () => setTab(id) }, label)));
}

function runTable(rows) {
  if (!rows?.length) return emptyState("No runs finished in the last 24 hours.");
  return [
    h("table", { class: "stats-table" },
      h("thead", {}, h("tr", {},
        h("th", {}, "Stage"), h("th", { class: "num" }, "n"),
        h("th", { class: "num" }, "Min"), h("th", { class: "num" }, "Q1"),
        h("th", { class: "num" }, "Median"), h("th", { class: "num" }, "Q3"),
        h("th", { class: "num" }, "Max"), h("th", { class: "outcomes" }, "Outcomes"))),
      h("tbody", {}, rows.map((row) => {
        const opts = { kind: "run", median: row.median };
        return h("tr", {},
          h("td", {}, STAGE_LABEL[row.stage] ?? `${row.stage[0].toUpperCase()}${row.stage.slice(1)}`),
          h("td", { class: "num" }, String(row.n)),
          statCell(row.min, opts), statCell(row.q1, opts),
          statCell(row.median, { ...opts, column: "median" }),
          statCell(row.q3, opts), statCell(row.max, opts),
          h("td", { class: "outcomes" }, outcomesOf(row)));
      }))),
    h("p", { class: "muted tight gap-top" }, "Yellow is above twice this stage's median; red is above five times."),
  ];
}

function e2eTable(e2e) {
  const landed = e2e?.landed ?? 0;
  const hours = 24;
  const buckets = (e2e?.buckets ?? [0, 0, 0, 0, 0, 0]).join(" · ");
  const summary = `${landed} landed in the last 24h (${(landed / hours).toFixed(1)} per hour) · ${buckets}`;
  if (!landed) return [h("p", { class: "muted tight" }, summary), emptyState("No issues landed in the last 24 hours.")];
  return [
    h("p", { class: "muted tight" }, summary),
    h("table", { class: "stats-table" },
      h("thead", {}, h("tr", {},
        h("th", {}, "Wait"), h("th", { class: "num" }, "n"),
        h("th", { class: "num" }, "Min"), h("th", { class: "num" }, "Q1"),
        h("th", { class: "num" }, "Median"), h("th", { class: "num" }, "Q3"),
        h("th", { class: "num" }, "Max"))),
      h("tbody", {}, (e2e.rows ?? []).map((row) => {
        const kind = row.key === "filed" ? "filed" : "wait";
        const opts = { kind, median: row.median };
        return h("tr", {},
          h("td", {}, WAIT_LABEL[row.key] ?? row.key),
          h("td", { class: "num" }, String(row.n)),
          statCell(row.min, opts), statCell(row.q1, opts),
          statCell(row.median, { ...opts, column: "median" }),
          statCell(row.q3, opts), statCell(row.max, opts));
      }))),
    h("p", { class: "muted tight gap-top" }, "Filed to landed uses those relative marks; wait times turn yellow at 1 hour and red at 4 hours."),
  ];
}

export function usageFacts(status) {
  const usage = status.usage;
  const fallback = !usage.enabled ? chip("check off") : !usage.last ? "not checked yet" : null;
  return h("dl", { class: "facts" },
    h("dt", {}, "Agent runs"), h("dd", {}, `${status.budget.used} of ${status.budget.limit} in the last 24 hours`),
    h("dt", {}, "Capacity"), h("dd", {}, fallback ?? capacityTiers(usage.last)),
    h("dt", {}, "Usage"), h("dd", {}, fallback ?? usageReadings(usage)));
}

export function usagePanel(status) {
  return h("section", { class: "panel" }, h("h2", {}, "Usage"), usageFacts(status));
}

export function floorStatsPanel(status, stats) {
  const tab = floorStatsTab();
  const body = tab === "usage" ? usageFacts(status)
    : stats == null ? emptyState("Could not read stats. Try again.")
    : tab === "runs" ? runTable(stats.runs) : e2eTable(stats.e2e);
  return h("section", { class: "panel" }, statsHead(tab), h("div", { id: "stats-panel", role: "tabpanel" }, body));
}

function capacityTiers(last) {
  const tiers = Object.entries(last.tiers ?? {});
  return tiers.length ? tiers.map(([tier, agent]) => [chip(`${tier}: ${agent ? agent.replace(":", " ") : "on hold"}`, agent ? "ok" : "hold"), " "]) : chip("held", "bad");
}

function usageReadings(usage) {
  const last = usage.last;
  const claude = last.readings?.claude ?? {};
  const cursor = last.readings?.cursor;
  const over = /^Claude is at \d/.test(last.why ?? "");
  const quota = claude.quota ?? {};
  const claudeLine = over ? last.why
    : claude.error ? `Claude: ${claude.error}`
    : quota.session !== undefined && quota.session !== null ? `Claude session ${quota.session}%${quota.week !== null && quota.week !== undefined ? `, week ${quota.week}%` : ""}`
    : "";
  const cursorLine = cursor?.logged_in ? "Cursor logged in" : "";
  const lines = [h("span", { class: over ? "usage-warn" : "" }, claudeLine), cursorLine && " · ", cursorLine].filter((x) => x !== "");
  const reading = claudeLine || cursorLine ? lines : null;
  return h("div", { class: "capacity" },
    h("div", { class: "muted usage-detail" }, reading, reading ? h("br") : null, `read ${ago(last.at)}`, " · ",
      h("button", { class: "link", disabled: usage.probing, onclick: () => attempt(() => api("/usage-probe", {}), "Checking agent capacity") },
        usage.probing ? "Checking…" : "Check again")),
    noFallback(last) ? h("div", { class: "usage-detail usage-warn" }, NO_FALLBACK) : null);
}
