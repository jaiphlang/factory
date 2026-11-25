// The floor: where every issue is on the line, what waits for you, what is
// running, and what has landed.

import { api, attempt } from "../lib/api.js";
import { emptyState, h } from "../lib/dom.js";
import { NO_FALLBACK, ago, chip, live, noFallback, phaseOf } from "../lib/format.js";
import { hooks, paint, ui } from "../lib/state.js";
import { banners } from "./chrome.js";
import { calibrationPanel } from "./calibration.js";
import { healthPanel } from "./health.js";
import { issueItem, legend, line } from "./parts.js";

// Settings shows Health and the score table; the Floor is at its limit of groups.
export { calibrationPanel, healthPanel };

// Where landed work is, and how it gets to your checkout: the Ship button
// runs the repository's ship flow, whose description is the button's subtitle.
function landed(status) {
  const clone = status.clone;
  const n = clone.ahead;
  const pull = clone.pull;
  return h("section", { class: "panel" },
    h("div", { class: "head" }, h("h2", {}, "Landed work"),
      n ? chip(`${n} ${n === 1 ? "commit" : "commits"} ahead of your ${status.base_branch}`, "you") : null),
    n
      ? [(clone.ahead_issues ?? []).length
            ? h("ul", { class: "landed-issues" }, clone.ahead_issues.map((issue) => h("li", {}, h("a", { class: "id", href: `#/issue/${issue.id}` }, issue.id), h("span", {}, issue.title))))
            : null,
          h("div", { class: "row gap-top" },
            h("button", { class: "small ship-landed", disabled: Boolean(pull?.pending), onclick: () => attempt(() => api("/clone/ship", {}), "Shipping") },
              pull?.pending ? "Shipping…" : "Ship"),
            h("span", { class: "muted" }, clone.ship?.description ?? "")),
          pull?.pending && pull.waiting
            ? h("p", { class: "muted tight" }, `Waiting for ${pull.waiting} to resolve the conflict with your ${status.base_branch}; shipping goes on by itself after it lands.`)
            : null]
      : h("p", { class: "muted tight" }, "Your checkout has everything the factory has landed."),
    shipOutcome(pull),
    ownCode(status.code));
}

// An inline status is two lines. A longer git reason stays on the record.
const INLINE_CHARS = 140;
function twoLines(text) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > INLINE_CHARS ? `${flat.slice(0, INLINE_CHARS - 1)}…` : flat;
}

// The last ship: the commit your checkout got and what the flow's own steps
// did, or why it stopped. The reason is one inline status, two lines.
function shipOutcome(pull) {
  if (!pull || pull.pending) return null;
  if (!pull.ok) return h("p", { class: "gap-top ship-lines", role: "status" }, chip(pull.refused ? "ship refused" : "ship failed", "bad"), " ", twoLines(pull.error));
  if (!pull.head) return null;
  return h("div", { class: "gap-top", role: "status" },
    h("p", { class: "tight" }, chip("shipped", "ok"), " ", `to ${String(pull.head).slice(0, 7)} ${ago(pull.at)}`),
    pull.steps ? h("p", { class: "muted tight ship-lines" }, twoLines(pull.steps)) : null);
}

// The code each half of the factory runs, and the clone's newer factory code.
function ownCode(code) {
  if (!code) return null;
  const short = (sha) => String(sha).slice(0, 7);
  const n = code.behind_count;
  return [
    h("p", { class: "muted tight gap-top" }, `Factory code ${short(code.running)} · workflows ${short(code.workflows)}`),
    n ? h("p", { class: "tight", role: "status" }, chip(`${n} newer`, "you"), " ", "The clone has factory code this process does not run. It runs after you ship it and the factory restarts.") : null,
  ];
}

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

export async function floorView() {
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
          landed(status),
          usagePanel(status)))];
  });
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
    chip(entry.issue ? entry.label ?? phaseOf(entry.def) : "running", "run", true),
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
