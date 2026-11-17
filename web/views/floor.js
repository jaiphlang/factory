// The floor: where every issue is on the line, what waits for you, what is
// running, and what has landed.

import { api, attempt } from "../lib/api.js";
import { emptyState, h } from "../lib/dom.js";
import { ago, chip } from "../lib/format.js";
import { paint, ui } from "../lib/state.js";
import { banners } from "./chrome.js";
import { issueItem, positions, STATIONS } from "./parts.js";

const DOTS = 6;
const TONE_LABEL = { running: "agent working", yours: "waiting for you", blocked: "waiting for another issue", queued: "waiting its turn" };

// The line: one station per stage, each a link to the issues there. Under
// the count, a dot per issue says why it is there; Build shows its slots.
function line(issues, policy) {
  const place = positions(issues);
  return h("div", { class: "line" }, STATIONS.map((station) => {
    const here = issues.filter((issue) => station.states.includes(issue.state));
    // Done keeps everything; its dots would only say "done" many times.
    const dotted = station.key === "done" ? [] : here;
    const tones = here.map((issue) => place.get(issue.id)?.tone);
    // A station whose issues all wait on other issues is idle, and looks it.
    const tone = tones.includes("running") ? "running" : tones.includes("yours") ? "waiting"
      : station.key === "done" && here.length ? "finished"
      : here.length && tones.every((t) => t === "blocked") ? "blocked" : here.length ? "busy" : "";
    const building = here.filter((issue) => issue.state === "building").length;
    const blocked = here.filter((issue) => place.get(issue.id)?.tone === "blocked");
    const waits = blocked.length === 1 ? `, 1 waits for ${blocked[0].after}` : blocked.length ? `, ${blocked.length} wait for others` : "";
    const caption = station.key === "build" && here.length ? `${building} of ${policy.max_parallel_builds} building${waits}` : station.caption;
    const breakdown = Object.entries(TONE_LABEL).map(([key, label]) => [tones.filter((t) => t === key).length, label]).filter(([n]) => n).map(([n, label]) => `${n} ${label}`);
    return h("a", { class: `station ${tone}`, href: `#/issues/${station.key}`, title: breakdown.join(", ") || `Nothing at ${station.label}` },
      h("span", { class: "lamp" }, here.length), h("b", {}, station.label),
      h("span", { class: "dots", "aria-hidden": "true" },
        dotted.slice(0, DOTS).map((issue) => h("i", { class: place.get(issue.id)?.tone ?? "" })),
        dotted.length > DOTS ? h("span", {}, `+${dotted.length - DOTS}`) : null),
      h("small", {}, caption));
  }));
}

const legend = () => h("p", { class: "line-legend muted" },
  Object.entries(TONE_LABEL).map(([key, label]) => h("span", {}, h("i", { class: key }), label)));

// Where landed work is, and how it gets to your checkout.
function landed(status) {
  const clone = status.clone;
  return h("section", { class: "panel" }, h("h2", {}, "Landed work"),
    clone.ahead
      ? [h("p", { class: "tight" }, chip(`${clone.ahead} commit(s) ahead of your ${status.base_branch}`, "you")),
          h("pre", {}, `git pull ${clone.path} ${status.base_branch}`),
          h("div", { class: "row gap-top" },
            h("button", { class: "small", disabled: clone.busy, title: "Fast-forward only. The factory never commits to your checkout.", onclick: () => attempt(() => api("/clone/pull", {}), "Fast-forwarding your checkout") }, "Pull into my checkout"))]
      : h("p", { class: "muted tight" }, "Your checkout has everything the factory has landed."),
    clone.pull && !clone.pull.ok ? h("p", { class: "gap-top", role: "status" }, chip("pull refused", "bad"), " ", clone.pull.error) : null,
    clone.needs_sync && !clone.sync_error ? h("p", { class: "muted gap-top" }, "Your branch has new commits; the clone takes them before the next merge.") : null);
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
    const other = [["attention", "need attention"], ["rejected", "rejected"], ["reverted", "reverted"]]
      .filter(([state]) => status.counts[state]).map(([state, label]) => `${status.counts[state]} ${label}`);
    return [
      h("div", { class: "head" },
        h("h1", {}, "Floor"),
        h("a", { class: "button primary", href: "#/issues", onclick: () => { ui.newIssue = true; } }, "New issue")),
      oneBanner(banners()),
      h("section", { class: "panel" }, line(issues, status.policy), legend(),
        other.length ? h("p", { class: "muted gap-top center" }, other.join(" · ")) : null),
      h("div", { class: "grid cols-2" },
        h("section", { class: "panel" }, h("h2", {}, `Needs you (${status.needs_you.length})`),
          status.needs_you.length ? h("div", { class: "list" }, status.needs_you.map(issueItem)) : emptyState("Nothing is waiting for you.")),
        h("div", { class: "stack" },
          h("section", { class: "panel" }, h("h2", {}, `Running now (${status.in_flight.length})`),
            status.in_flight.length
              ? h("div", { class: "list" }, status.in_flight.map((entry) =>
                  h("a", { class: "item", href: entry.key ? `#/run/${encodeURIComponent(entry.key)}` : "#/runs" },
                    h("span", { class: "id" }, entry.issue ?? entry.schedule ?? entry.connector ?? "—"),
                    h("span", {}, h("div", { class: "title mono" }, entry.def), h("div", { class: "sub" }, `started ${ago(entry.started_at)}`)),
                    chip("running", "run", true))))
              : emptyState("Nothing is running.")),
          landed(status))),
      h("details", { class: "more-floor" }, h("summary", {}, "Activity and usage"),
        h("div", { class: "grid cols-2" },
          h("section", { class: "panel" }, h("h2", {}, "Activity"),
            activity.events.length
              ? h("ul", { class: "feed" }, activity.events.slice(0, 25).map((event) =>
                  h("li", {}, h("span", { class: "pin" }),
                    h("span", { class: "what" }, event.issue ? [h("a", { href: `#/issue/${event.issue}` }, event.issue), " "] : null, event.text,
                      h("span", { class: "muted" }, ` · ${event.by} · ${ago(event.at)}`)))))
              : emptyState("No activity yet.")),
          h("section", { class: "panel" }, h("h2", {}, "Today"),
            h("dl", { class: "facts" },
              h("dt", {}, "Agent runs"), h("dd", {}, `${status.budget.used} of ${status.budget.limit} in the last 24 hours`),
              h("dt", {}, "Claude usage"), h("dd", {}, usageLine(status.usage))))))];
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
