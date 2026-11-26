// The floor: where every issue is on the line, what waits for you, what is
// running, and what has landed.

import { api, attempt } from "../lib/api.js";
import { emptyState, h } from "../lib/dom.js";
import { NO_FALLBACK, ago, chip, clock, live, noFallback, phaseOf, runTag } from "../lib/format.js";
import { hooks, paint, ui } from "../lib/state.js";
import { banners } from "./chrome.js";
import { calibrationPanel } from "./calibration.js";
import { healthPanel } from "./health.js";
import { issueItem, legend, line } from "./parts.js";

// Settings shows Health and the score table; the Floor is at its limit of groups.
export { calibrationPanel, healthPanel };

// Ready to ship: what the next ship carries, one row per commit your
// checkout does not have, oldest first; the Ship button, which runs the
// repository's ship flow (its description is the subtitle); and at most one
// status line.
function readyToShip(status) {
  const clone = status.clone;
  const rows = [...(clone.ahead_issues ?? [])].reverse();
  const pending = Boolean(clone.pull?.pending);
  return h("section", { class: "panel", id: "ready-to-ship" },
    h("div", { class: "head" }, h("h2", {}, "Ready to ship"), rows.length ? chip(`${rows.length} to ship`, "you") : null),
    rows.length
      ? [h("ul", { class: "landed-issues" }, rows.map(shipRow)),
          h("div", { class: "row gap-top" },
            h("button", { class: "small ship-landed", disabled: pending, onclick: () => attempt(() => api("/clone/ship", {}), "Shipping") }, "Ship"),
            h("span", { class: "muted" }, clone.ship?.description ?? ""))]
      : h("p", { class: "muted tight" }, "Nothing to ship. Your checkout has everything that landed."),
    shipStatus(status));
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

// The one status line: shipping, why the last ship stopped and what to do,
// a restart the new code needs, or what the last ship carried.
function shipStatus(status) {
  const pull = status.clone.pull;
  const line = (text, extra = {}) => h("p", { class: "tight gap-top ship-lines", role: "status", ...extra }, text);
  if (pull?.pending) {
    return line(pull.waiting ? `Waiting for ${pull.waiting} to resolve the conflict with your ${status.base_branch}; shipping goes on by itself after it lands.` : "Shipping…");
  }
  if (pull && pull.ok === false) return line(stopped(pull, status.base_branch));
  if (status.code?.restart) return line("The factory still runs the code from before the last ship. Restart it to use the new code.");
  const last = status.clone.last_ship;
  return last ? line(shippedText(last), pull?.steps ? { title: pull.steps } : {}) : null;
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

// "Shipped I-0251 and 2 more at 11:42.": the first issue it carried and how
// many more rows went with it. A ship recorded without them names its commit.
function shippedText(last) {
  const at = sameDay(last.at) ? new Date(last.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : clock(last.at);
  const issues = last.issues ?? [];
  const rows = Math.max(last.commits ?? 0, issues.length);
  if (issues.length) return `Shipped ${issues[0]}${rows > 1 ? ` and ${rows - 1} more` : ""} at ${at}.`;
  if (rows) return `Shipped ${rows} ${rows === 1 ? "commit" : "commits"} at ${at}.`;
  return `Shipped ${String(last.commit).slice(0, 7)} at ${at}.`;
}

const sameDay = (iso) => new Date(iso).toDateString() === new Date().toDateString();

// At most one banner is open; the rest wait behind it.
export function oneBanner(items) {
  if (items.length < 2) return items;
  const first = items.findIndex((node) => node.classList.contains("bad"));
  const [head] = items.splice(Math.max(first, 0), 1);
  return [head, h("details", { class: "more-notices" }, h("summary", {}, `${items.length} more notice(s)`), items)];
}

const ACTIVITY_PAGE = 10;

// Newest first. Load more sits under the list and is on the first view
// whenever more events exist than the page shows.
function activityFeed(events) {
  if (!events.length) return emptyState("No activity yet.");
  const limit = ui.activityLimit ?? ACTIVITY_PAGE;
  return [
    h("ul", { class: "feed activity" }, events.slice(0, limit).map((event) =>
      h("li", { class: event.issue ? "" : "plain" },
        event.issue ? h("a", { class: "id", href: `#/issue/${event.issue}` }, event.issue) : null,
        h("span", { class: "feed-what" },
          event.issue && event.title ? h("span", { class: "feed-title" }, event.title) : null,
          h("span", { class: event.issue ? "feed-meta muted" : "feed-text" },
            event.issue ? `${event.text} · ${event.by} · ${ago(event.at)}` : [event.text, h("span", { class: "muted" }, ` · ${event.by} · ${ago(event.at)}`)]))))),
    events.length > limit
      ? h("button", { class: "link gap-top", onclick: () => { ui.activityLimit = limit + ACTIVITY_PAGE; hooks.refresh(true); } }, "Load more")
      : null,
  ];
}

// `ship` (#/ship, the Ship station) opens the page at Ready to ship, once.
export async function floorView(arg = "") {
  const [status, activity, { issues }] = await Promise.all([api("/status"), api("/activity"), api("/issues")]);
  ui.status = status;
  paint([status, activity, issues.map((issue) => [issue.id, issue.state, issue.after, issue.waiting, issue.wait_kind]), ui.activityLimit], () => {
    const other = [["attention", "need attention"]]
      .filter(([state]) => status.counts[state]).map(([state, label]) => `${status.counts[state]} ${label}`);
    return [
      oneBanner(banners()),
      h("section", { class: "panel" }, line(issues, status.policy), legend(issues),
        other.length ? h("p", { class: "muted gap-top center" }, other.join(" · ")) : null),
      h("div", { class: "grid cols-2" },
        h("div", { class: "stack" },
          h("section", { class: "panel" }, h("h2", {}, `Needs you (${status.needs_you.length})`),
            status.needs_you.length ? h("div", { class: "list" }, status.needs_you.map(issueItem)) : emptyState("Nothing is waiting for you.")),
          h("section", { class: "panel" }, h("h2", {}, "Activity"), activityFeed(activity.events))),
        h("div", { class: "stack" },
          h("section", { class: "panel" }, h("h2", {}, `Running now (${status.in_flight.length})`),
            status.in_flight.length
              ? h("div", { class: "list" }, status.in_flight.map(runningItem))
              : emptyState(status.idle ? status.idle.text : "Nothing is running.")),
          readyToShip(status),
          usagePanel(status)))];
  });
  if (arg !== "ship") ui.shipOpened = false;
  else if (!ui.shipOpened) {
    ui.shipOpened = true;
    document.getElementById("ready-to-ship")?.scrollIntoView?.({ block: "start" });
  }
}

// One in-flight row. An issue run opens the issue; the def name opens the
// run (a nested link is invalid, so the row is not itself an anchor). A
// schedule run still opens the run.
function runningItem(entry) {
  const runHref = entry.key ? `#/run/${encodeURIComponent(entry.key)}` : "#/runs";
  const dest = entry.issue ? `#/issue/${entry.issue}` : runHref;
  const def = entry.issue
    ? h("a", {
        class: entry.title ? "mono" : "title mono",
        href: runHref,
        onclick: (event) => {
          event.stopPropagation?.();
          location.hash = runHref;
        },
      }, entry.def)
    : entry.title
      ? h("span", { class: "mono" }, entry.def)
      : h("div", { class: "title mono" }, entry.def);
  const elapsed = live(entry.started_at, "ago");
  const since = entry.note ?? (elapsed ? ["started ", elapsed] : null);
  const body = entry.title
    ? h("span", {}, h("div", { class: "title" }, entry.title), h("div", { class: "sub" }, def, since ? [" · ", since] : null))
    : h("span", {}, def, h("div", { class: "sub" }, since));
  const children = [
    h("span", { class: "id" }, entry.issue ?? entry.schedule ?? "—"),
    body,
    runningChip(entry),
  ];
  const go = () => { location.hash = dest; };
  if (!entry.issue) return h("a", { class: "item", href: dest, onclick: go }, ...children);
  return h("div", {
    class: "item",
    tabindex: "0",
    onclick: go,
    onkeydown: (event) => { if (event.key === "Enter" && event.target === event.currentTarget) go(); },
  }, ...children);
}

// The run's tag: its label as one word with the explanation on hover, else
// the stage its def belongs to.
function runningChip(entry) {
  const tag = entry.issue ? runTag(entry.label, entry.def) : null;
  const node = chip(tag?.text ?? (entry.issue ? phaseOf(entry.def) : "running"), "run", true);
  if (tag?.title) node.setAttribute("title", tag.title);
  return node;
}

// The Usage panel Floor and Settings share: Agent runs, Capacity and Usage rows.
export function usagePanel(status) {
  const usage = status.usage;
  const fallback = !usage.enabled ? chip("check off") : !usage.last ? "not checked yet" : null;
  return h("section", { class: "panel" }, h("h2", {}, "Usage"),
    h("dl", { class: "facts" },
      h("dt", {}, "Agent runs"), h("dd", {}, `${status.budget.used} of ${status.budget.limit} in the last 24 hours`),
      h("dt", {}, "Capacity"), h("dd", {}, fallback ?? capacityTiers(usage.last)),
      h("dt", {}, "Usage"), h("dd", {}, fallback ?? usageReadings(usage))));
}

function capacityTiers(last) {
  const tiers = Object.entries(last.tiers ?? {});
  return tiers.length ? tiers.map(([tier, agent]) => [chip(`${tier}: ${agent ? agent.replace(":", " ") : "on hold"}`, agent ? "ok" : "hold"), " "]) : chip("held", "bad");
}

// Readings, when they were read, a Check again link, and why (once).
function usageReadings(usage) {
  const last = usage.last;
  const claude = last.readings?.claude ?? {};
  const cursor = last.readings?.cursor;
  const over = /^Claude is at \d/.test(last.why ?? "");
  const claudeLine = over ? last.why
    : claude.error ? `Claude: ${claude.error}`
    : claude.session !== undefined ? `Claude session ${claude.session}%${claude.week !== null && claude.week !== undefined ? `, week ${claude.week}%` : ""}`
    : "";
  const cursorLine = cursor?.ok ? "Cursor logged in" : "";
  const lines = [h("span", { class: over ? "usage-warn" : "" }, claudeLine), cursorLine && " · ", cursorLine].filter((x) => x !== "");
  const reading = claudeLine || cursorLine ? lines : null;
  return h("div", { class: "capacity" },
    h("div", { class: "muted usage-detail" }, reading, reading ? h("br") : null, `read ${ago(last.at)}`, " · ",
      h("button", { class: "link", disabled: usage.probing, onclick: () => attempt(() => api("/usage-probe", {}), "Checking agent capacity") },
        usage.probing ? "Checking…" : "Check again")),
    noFallback(last) ? h("div", { class: "usage-detail usage-warn" }, NO_FALLBACK) : null);
}
