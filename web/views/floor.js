// The floor: where every issue is on the line, what waits for you, what is
// running, and what has landed.

import { api, attempt } from "../lib/api.js";
import { emptyState, h } from "../lib/dom.js";
import { ago, chip, clock } from "../lib/format.js";
import { paint, ui } from "../lib/state.js";
import { banners } from "./chrome.js";
import { issueItem, legend, line } from "./parts.js";

// Where landed work is, and how it gets to your checkout.
function landed(status) {
  const clone = status.clone;
  return h("section", { class: "panel" }, h("h2", {}, "Landed work"),
    clone.ahead
      ? [h("p", { class: "tight" }, chip(`${clone.ahead} commit(s) ahead of your ${status.base_branch}`, "you")),
          h("pre", {}, `git pull ${clone.path} ${status.base_branch}`),
          h("div", { class: "row gap-top" },
            h("button", { class: "small", disabled: Boolean(clone.pull?.pending), title: "Fast-forward only. The factory never commits to your checkout.", onclick: () => attempt(() => api("/clone/pull", {}), "Pulling into your checkout") },
              clone.pull?.pending ? "Pulling…" : "Pull into my checkout"))]
      : h("p", { class: "muted tight" }, "Your checkout has everything the factory has landed."),
    clone.pull && !clone.pull.ok ? h("p", { class: "gap-top", role: "status" }, chip("pull refused", "bad"), " ", clone.pull.error) : null,
    clone.needs_sync && !clone.sync_error ? h("p", { class: "muted gap-top" }, clone.pull?.pending
      ? "Your branch has new commits; the clone takes them first, then your checkout is pulled."
      : "Your branch has new commits; the clone takes them before the next merge or pull.") : null);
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
      h("section", { class: "panel" }, line(issues, status.policy), legend(),
        other.length ? h("p", { class: "muted gap-top center" }, other.join(" · ")) : null),
      h("div", { class: "grid cols-2" },
        h("div", { class: "stack" },
          h("section", { class: "panel" }, h("h2", {}, `Needs you (${status.needs_you.length})`),
            status.needs_you.length ? h("div", { class: "list" }, status.needs_you.map(issueItem)) : emptyState("Nothing is waiting for you.")),
          h("section", { class: "panel" }, h("h2", {}, "Activity"),
            activity.events.length
              ? h("ul", { class: "feed" }, activity.events.slice(0, 10).map((event) =>
                  h("li", {}, h("span", { class: "pin" }),
                    h("span", { class: "what" }, event.issue ? [h("a", { href: `#/issue/${event.issue}` }, event.issue), " "] : null, event.text,
                      h("span", { class: "muted" }, ` · ${event.by} · ${ago(event.at)}`)))))
              : emptyState("No activity yet."))),
        h("div", { class: "stack" },
          h("section", { class: "panel" }, h("h2", {}, `Running now (${status.in_flight.length})`),
            status.in_flight.length
              ? h("div", { class: "list" }, status.in_flight.map((entry) =>
                  h("a", { class: "item", href: entry.key ? `#/run/${encodeURIComponent(entry.key)}` : "#/runs" },
                    h("span", { class: "id" }, entry.issue ?? entry.schedule ?? entry.connector ?? "—"),
                    h("span", {}, h("div", { class: "title mono" }, entry.def), h("div", { class: "sub" }, `started ${ago(entry.started_at)}`)),
                    chip("running", "run", true))))
              : emptyState("Nothing is running.")),
          landed(status),
          h("section", { class: "panel" }, h("h2", {}, "Usage"),
            h("dl", { class: "facts" },
              h("dt", {}, "Agent runs"), h("dd", {}, `${status.budget.used} of ${status.budget.limit} in the last 24 hours`),
              h("dt", {}, "Claude usage"), h("dd", {}, usageLine(status.usage)),
              h("dt", {}, "Cursor fallback"), h("dd", {}, fallbackLine(status.fallback))))))];
  });
}

export function usageLine(usage) {
  if (!usage.enabled) return chip("gate off");
  const last = usage.last;
  if (!last) return "not read yet";
  if (last.session === null) {
    return [chip("unreadable", "bad"), h("span", { class: "muted" }, ` read ${ago(last.at)}`),
      h("div", { class: "muted usage-detail" }, last.detail || "The usage probe failed.")];
  }
  return [chip(`session ${last.session}%`, last.ok ? "ok" : "bad"), " ",
    last.week !== null ? chip(`week ${last.week}%`, last.week > usage.threshold ? "bad" : "") : null,
    h("span", { class: "muted" }, ` read ${ago(last.at)}`)];
}

// The Cursor fallback: whether it is taking Claude's work, waiting, or
// paused after a Cursor limit, and how much it ran.
export function fallbackLine(fallback) {
  const runs = fallback.runs_24h ? h("span", { class: "muted" }, ` ${fallback.runs_24h} run(s) in 24 hours`) : null;
  switch (fallback.state) {
    case "off": return [chip("off"), " ", h("a", { href: "#/settings" }, "Settings"),
      fallback.login_ok ? null : h("div", { class: "muted usage-detail" }, fallback.login_detail)];
    case "unavailable": return [chip("not logged in", "bad"), h("div", { class: "muted usage-detail" }, fallback.detail)];
    case "paused": return [chip(`paused until ${clock(fallback.resume_at)}`, "bad"), runs, fallback.detail ? h("div", { class: "muted usage-detail" }, fallback.detail) : null];
    case "in_use": return [chip("in use: Claude is held", "you"), runs];
    default: return [chip("standby", "ok"), runs];
  }
}
