// The floor: where every issue is on the line, what waits for you, what is
// running, and what has landed.

import { api, attempt } from "../lib/api.js";
import { emptyState, h, notice } from "../lib/dom.js";
import { ago, byName, live, phaseChip, phaseOf, runTag } from "../lib/format.js";
import { forgetSignature, hooks, issueIdsOf, paint, ui } from "../lib/state.js";
import { banners, legend } from "./chrome.js";
import { issueItem, line } from "./parts.js";
import { floorStatsPanel, floorStatsTab, usagePanel } from "./stats.js";

export { usagePanel };

// Ready to ship: the heading with Ship at its top right, one row per commit
// your checkout does not have, oldest first, then a muted summary line that
// closes the panel. The count lives only in that line.
function readyToShip(status) {
  const clone = status.clone;
  const rows = [...(clone.ahead_issues ?? [])].reverse();
  const pending = Boolean(clone.pull?.pending);
  const n = rows.length;
  const label = pending ? "Shipping…" : "Ship";
  return h("section", { class: "panel", id: "ready-to-ship" },
    h("div", { class: "head" },
      h("h2", {}, "Ready to ship"),
      n || pending
        ? h("button", { class: "ship-landed btn-ship", "aria-label": label, disabled: pending, onclick: () => attempt(() => api("/clone/ship", {}), "Shipping") },
            h("span", { class: "ship-rocket", "aria-hidden": "true" }, "🚀"), label)
        : null),
    n ? h("ul", { class: "landed-issues" }, rows.map(shipRow)) : null,
    shipSummary(status));
}

// One muted line: how many wait, then last shipped, a stop/fail, or a
// conflict wait. A ship in progress leaves this text as it is. Steps from
// a successful ship stay as hover text.
function shipSummary(status) {
  const clone = status.clone;
  const pull = clone.pull;
  const n = (clone.ahead_issues ?? []).length;
  const last = clone.last_ship;
  const first = n === 0 ? "Nothing to ship." : `${n} commit${n === 1 ? "" : "s"} ahead.`;
  const rest = summaryRest(status, n, last, pull);
  const hover = pull?.ok && !pull?.pending && pull?.steps ? { title: pull.steps } : {};
  return h("p", { class: "muted tight ship-lines", role: "status", ...hover }, first, rest ? [" ", rest] : null);
}

function summaryRest(status, n, last, pull) {
  if (pull?.pending && pull.waiting) {
    return `Waiting for ${pull.waiting} to resolve the conflict with your ${status.base_branch}; shipping goes on by itself after it lands.`;
  }
  // A stopped or failed ship is an error notice (shipNotice), not this line.
  if (pull && pull.ok === false && !pull.pending) return null;
  if (n === 0) return "Your checkout has everything that landed.";
  if (!last) return null;
  return ["Last shipped ", live(last.at, "ago") || "earlier", ` (${String(last.commit).slice(0, 7)})`];
}

// An issue commit: its id and title. Any other commit: its short hash and
// subject, with what made it when that is known (Settings, Sync, Undo).
function shipRow(row) {
  if (row.id) return h("li", {}, h("a", { class: "id", href: `#/issue/${row.id}` }, row.id), h("span", {}, row.title));
  return h("li", {}, h("span", { class: "id" }, String(row.commit).slice(0, 7)),
    h("span", {}, row.subject, row.label ? [" ", h("span", { class: "muted" }, row.label)] : null));
}

// An inline status is two lines. A longer git reason stays on the record.
const INLINE_CHARS = 140;
function twoLines(text) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > INLINE_CHARS ? `${flat.slice(0, INLINE_CHARS - 1)}…` : flat;
}

// Why a ship stopped, in plain words with the fix.
function stopped(pull, branch) {
  const why = twoLines(pull.error).replace(/[.;\s]+$/, "");
  if (!pull.refused) return `Ship failed: ${why}.`;
  const dirty = /^your checkout has uncommitted changes(?: in (\d+ files?))?/.exec(why);
  if (dirty) return `Ship stopped: your checkout has uncommitted changes${dirty[1] ? ` in ${dirty[1]}` : ""}. Commit or stash them, then ship again.`;
  if (/^your checkout is on /.test(why)) return `Ship stopped: ${why}. Switch to ${branch}, then ship again.`;
  return `Ship stopped: ${why}.`;
}

const ACTIVITY_PAGE = 10;

// An overlay that loosens landing, said once on the Floor.
function looseBanner(status) {
  const items = status.loose ?? [];
  if (!items.length) return null;
  return notice("info",
    `Overridden on this machine: ${items.join(", ")}. Landing is looser than the repository. Reset in Settings.`);
}

// A ship that stopped or failed is an error: it says why and what to do.
// Dismissing it is kept in this browser, keyed by the text and time of the
// failure, so a different failure shows again. When storage is blocked the
// dismissal lasts until reload.
const SHIP_DISMISSED_KEY = "jaiph-dismissed-ship-notice";
let shipDismissedHere = "";

function dismissedShip() {
  try { return localStorage.getItem(SHIP_DISMISSED_KEY) ?? shipDismissedHere; } catch (error) { return shipDismissedHere; }
}

function dismissShip(key) {
  shipDismissedHere = key;
  try { localStorage.setItem(SHIP_DISMISSED_KEY, key); } catch (error) { /* Storage can be blocked; the dismissal lasts until reload. */ }
  forgetSignature();
  hooks.redraw();
}

function shipNotice(status) {
  const pull = status.clone?.pull;
  if (!pull || pull.ok !== false || pull.pending) return null;
  const text = stopped(pull, status.base_branch);
  const key = `${pull.at ?? ""} ${text}`;
  if (dismissedShip() === key) return null;
  return notice("error", text, h("button", { class: "link", onclick: () => dismissShip(key) }, "Dismiss"));
}

// Why nothing runs, as a notice. A worker, pause or budget notice that already
// says it hides this one. A worker that cannot start is an error.
const IDLE_SEVERITY = { worker_down: "error", worker_shipped: "error", agent_refresh: "warning", paused: "warning", budget: "warning", capacity: "warning" };

function idleNotice(status) {
  const idle = status.idle;
  if (!idle) return null;
  const problems = (status.worker?.problems ?? []).map((problem) => problem.kind);
  if ((idle.code === "worker_down" || idle.code === "worker_shipped") && problems.includes(idle.code === "worker_down" ? "down" : "shipped")) return null;
  if (idle.code === "paused" && status.paused) return null;
  if (idle.code === "budget" && status.budget?.exhausted) return null;
  return notice(IDLE_SEVERITY[idle.code] ?? "info", idle.text);
}

// Newest first. Load more sits under the list, lined up with titles, and is
// on the first view whenever more events exist than the page shows.
function activityFeed(events) {
  if (!events.length) return emptyState("No activity yet.");
  const limit = ui.activityLimit ?? ACTIVITY_PAGE;
  return [
    h("ul", { class: "feed activity" }, events.slice(0, limit).map((event) =>
      h("li", {},
        event.issue ? h("a", { class: "id", href: `#/issue/${event.issue}` }, event.issue) : h("span", { class: "id", title: event.tag ? String(event.tag) : undefined }, String(event.tag ?? "").toLowerCase()),
        h("span", { class: "feed-what" },
          event.issue && event.title
            ? [h("span", { class: "feed-title" }, event.title), h("span", { class: "feed-meta muted" }, `${event.text} · ${byName(event.by)} · ${ago(event.at)}`)]
            : [h("span", { class: "feed-text" }, event.text), h("span", { class: "feed-meta muted" }, `${byName(event.by)} · ${ago(event.at)}`)])))),
    events.length > limit
      ? h("div", { class: "feed-more" },
          h("button", { class: "link", onclick: () => { ui.activityLimit = limit + ACTIVITY_PAGE; hooks.redraw(); } }, "Load more"))
      : null,
  ];
}

// `#/ship` (help and deep links) opens the page at Ready to ship, once.
export async function floorView(arg = "") {
  const [status, activity, { issues }, stats] = await Promise.all([
    api("/status"), api("/activity"), api("/issues"),
    api("/stats?hours=24").catch(() => null),
  ]);
  ui.status = status;
  ui.issueIds = issueIdsOf(issues);
  paint([status, activity, issues.map((issue) => [issue.id, issue.state, issue.failed_from, issue.after, issue.waiting, issue.wait_kind]), ui.activityLimit, floorStatsTab(), stats, ui.legendHidden], () => {
    return [
      h("section", { class: "panel" }, line(issues, status.policy, "", status.lane_hold), legend(issues)),
      h("div", { class: "grid cols-2" },
        h("div", { class: "stack" },
          banners(looseBanner(status), idleNotice(status), shipNotice(status)),
          h("section", { class: "panel" }, h("h2", {}, `Needs you (${status.needs_you.length})`),
            status.needs_you.length ? h("div", { class: "list" }, status.needs_you.map(issueItem)) : emptyState("Nothing is waiting for you.")),
          h("section", { class: "panel" }, h("h2", {}, "Activity"), activityFeed(activity.events))),
        h("div", { class: "stack" },
          h("section", { class: "panel" }, h("h2", {}, `Running now (${status.in_flight.length})`),
            status.in_flight.length
              ? h("div", { class: "list" }, status.in_flight.map(runningItem))
              : emptyState("Nothing is running.")),
          readyToShip(status),
          floorStatsPanel(status, stats)))];
  });
  if (arg !== "ship") ui.shipOpened = false;
  else if (!ui.shipOpened) {
    ui.shipOpened = true;
    document.getElementById("ready-to-ship")?.scrollIntoView?.({ block: "start" });
  }
}

// One in-flight row. An issue run opens the issue; its tag opens the
// run (a nested link is invalid, so the row is not itself an anchor). A
// schedule run still opens the run.
function runningItem(entry) {
  const runHref = entry.key ? `#/run/${encodeURIComponent(entry.key)}` : "#/runs";
  const dest = entry.issue ? `#/issue/${entry.issue}` : runHref;
  const def = entry.title
    ? h("span", { class: "mono" }, entry.def)
    : h("div", { class: "title mono" }, entry.def);
  const elapsed = live(entry.started_at, "ago");
  const since = entry.note ?? (elapsed ? ["started ", elapsed] : null);
  const body = entry.issue
    ? h("span", {}, entry.title ? h("div", { class: "title" }, entry.title) : null, h("div", { class: "sub" }, since))
    : entry.title
      ? h("span", {}, h("div", { class: "title" }, entry.title), h("div", { class: "sub" }, def, since ? [" · ", since] : null))
      : h("span", {}, def, h("div", { class: "sub" }, since));
  const children = [
    h("span", { class: "id" }, entry.issue ?? entry.schedule ?? "—"),
    body,
    entry.issue ? runLink(runningChip(entry), runHref) : runningChip(entry),
  ];
  const go = () => { location.hash = dest; };
  if (!entry.issue) return h("a", { class: "item", href: dest, onclick: go }, ...children);
  return h("div", {
    class: "item",
    tabindex: "0",
    onclick: go,
    onkeydown: (event) => { if ((event.key === "Enter" || event.key === " ") && event.target === event.currentTarget) { event.preventDefault(); go(); } },
  }, ...children);
}

// The tag as the link to the run; the row itself opens the issue.
function runLink(node, href) {
  return h("a", {
    href,
    onclick: (event) => {
      event.stopPropagation?.();
      location.hash = href;
    },
  }, node);
}

// The run's tag: its label as one word with the explanation on hover, else
// the stage its def belongs to.
function runningChip(entry) {
  const tag = entry.issue ? runTag(entry.label, entry.def) : null;
  const node = phaseChip(tag?.text ?? (entry.issue ? phaseOf(entry.def) : "running"), true);
  if (tag?.title) node.setAttribute("title", tag.title);
  return node;
}

