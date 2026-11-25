// The floor: where every issue is on the line, what waits for you, what is
// running, and what has landed.

import { api, attempt } from "../lib/api.js";
import { emptyState, h } from "../lib/dom.js";
import { NO_FALLBACK, ago, chip, noFallback, phaseOf } from "../lib/format.js";
import { paint, ui } from "../lib/state.js";
import { banners } from "./chrome.js";
import { healthPanel } from "./health.js";
import { issueItem, legend, line } from "./parts.js";

// Settings shows the Health panel; the Floor is at its limit of groups.
export { healthPanel };

// Where landed work is, and how it gets to your checkout. When the clone
// has newer factory code, Pull and restart takes the pull button's place.
function landed(status) {
  const clone = status.clone;
  const n = clone.ahead;
  const update = updateButton(status);
  return h("section", { class: "panel" },
    h("div", { class: "head" }, h("h2", {}, "Landed work"),
      n ? chip(`${n} ${n === 1 ? "commit" : "commits"} ahead of your ${status.base_branch}`, "you") : null),
    n
      ? [(clone.ahead_issues ?? []).length
            ? h("ul", { class: "landed-issues" }, clone.ahead_issues.map((issue) => h("li", {}, h("a", { class: "id", href: `#/issue/${issue.id}` }, issue.id), h("span", {}, issue.title))))
            : null,
          update ? null : h("div", { class: "row gap-top" },
            h("button", { class: "small pull-landed", disabled: Boolean(clone.pull?.pending), title: "Fast-forward only: your checkout gets the clone's commits, never one of the factory's own.", onclick: () => attempt(() => api("/clone/pull", {}), "Pulling into your checkout") },
              clone.pull?.pending ? "Pulling…" : "Pull into my checkout")),
          clone.pull?.pending && clone.pull.waiting
            ? h("p", { class: "muted tight" }, `Waiting for ${clone.pull.waiting} to resolve the conflict with your ${status.base_branch}; the pull goes on by itself after it lands.`)
            : null]
      : h("p", { class: "muted tight" }, "Your checkout has everything the factory has landed."),
    clone.pull && !clone.pull.ok ? h("p", { class: "gap-top", role: "status" }, chip("pull refused", "bad"), " ", clone.pull.error) : null,
    ownCode(status.code, update));
}

// Pull and restart, when the clone has factory code this process lacks and
// the launcher can start it again; else null.
function updateButton(status) {
  const code = status.code;
  if (!code?.behind_count || !status.restartable) return null;
  return h("div", { class: "row gap-top" },
    h("button", { class: "small", disabled: Boolean(code.updating), title: "Fast-forwards your checkout, then restarts the factory; runs in flight go back in line", onclick: () => attempt(() => api("/clone/update", {}), "Pulling and restarting") },
      code.updating ? "Restarting…" : "Pull and restart"));
}

// The code each half of the factory runs, and what Pull and restart does.
function ownCode(code, update) {
  if (!code) return null;
  const short = (sha) => String(sha).slice(0, 7);
  const n = code.behind_count;
  const how = code.updating?.step === "pull" ? "Pulling into your checkout, then restarting."
    : code.updating ? (code.updating.by === "factory" ? "Restarting once runs in flight finish." : "Restarting.")
    : !update ? "Pull, then restart the factory yourself."
    : code.auto ? `Not by itself: ${code.auto}.`
    : "The factory pulls and restarts by itself once runs in flight finish.";
  return [
    h("p", { class: "muted tight gap-top" }, `Factory code ${short(code.running)} · workflows ${short(code.workflows)}`),
    n ? h("p", { class: "tight", role: "status" }, chip(`${n} newer`, "you"), " ", `The clone has factory code this process does not run. ${how}`) : null,
    update,
    code.failed ? h("p", { class: "gap-top", role: "status" }, chip("restart stopped", "bad"), " ", code.failed) : null,
  ];
}

// At most one banner is open; the rest wait behind it.
export function oneBanner(items) {
  if (items.length < 2) return items;
  const first = items.findIndex((node) => node.classList.contains("bad"));
  const [head] = items.splice(Math.max(first, 0), 1);
  return [head, h("details", { class: "more-notices" }, h("summary", {}, `${items.length} more notice(s)`), items)];
}

export async function floorView() {
  const [status, activity, { issues }] = await Promise.all([api("/status"), api("/activity"), api("/issues")]);
  ui.status = status;
  paint([status, activity, issues.map((issue) => [issue.id, issue.state, issue.after])], () => {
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
          h("section", { class: "panel" }, h("h2", {}, "Activity"),
            activity.events.length
              ? h("ul", { class: "feed activity" }, activity.events.slice(0, 10).map((event) =>
                  h("li", { class: event.issue ? "" : "plain" },
                    event.issue ? h("a", { class: "id", href: `#/issue/${event.issue}` }, event.issue) : null,
                    h("span", { class: "feed-what" },
                      event.issue && event.title ? h("span", { class: "feed-title" }, event.title) : null,
                      h("span", { class: event.issue ? "feed-meta muted" : "feed-text" },
                        event.issue ? `${event.text} · ${event.by} · ${ago(event.at)}` : [event.text, h("span", { class: "muted" }, ` · ${event.by} · ${ago(event.at)}`)])))))
              : emptyState("No activity yet."))),
        h("div", { class: "stack" },
          h("section", { class: "panel" }, h("h2", {}, `Running now (${status.in_flight.length})`),
            status.in_flight.length
              ? h("div", { class: "list" }, status.in_flight.map((entry) =>
                  h("a", { class: "item", href: entry.key ? `#/run/${encodeURIComponent(entry.key)}` : "#/runs" },
                    h("span", { class: "id" }, entry.issue ?? entry.schedule ?? "—"),
                    entry.title
                      ? h("span", {}, h("div", { class: "title" }, entry.title), h("div", { class: "sub" }, h("span", { class: "mono" }, entry.def), ` · ${entry.note ?? `started ${ago(entry.started_at)}`}`))
                      : h("span", {}, h("div", { class: "title mono" }, entry.def), h("div", { class: "sub" }, entry.note ?? `started ${ago(entry.started_at)}`)),
                    chip(entry.issue ? entry.label ?? phaseOf(entry.def) : "running", "run", true))))
              : emptyState(status.idle ? status.idle.text : "Nothing is running.")),
          landed(status),
          usagePanel(status)))];
  });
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
