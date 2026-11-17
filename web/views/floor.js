// The floor: where every issue is on the line, what waits for you, what is
// running, and what has landed.

import { api, attempt } from "../lib/api.js";
import { emptyState, h } from "../lib/dom.js";
import { ago, chip } from "../lib/format.js";
import { paint, ui } from "../lib/state.js";
import { banners } from "./chrome.js";
import { issueItem } from "./parts.js";

const STATIONS = [
  ["Inbox", ["proposed", "queued", "needs_info"], "arrives"],
  ["Triage", ["triaging"], "agent plans"],
  ["Plan", ["plan_review"], "you approve"],
  ["Build", ["ready", "building"], "agent writes a patch"],
  ["Merge", ["built", "merging"], "agent reviews"],
  ["Review", ["review"], "you decide"],
  ["Land", ["approved", "landing"], "scripts only"],
  ["Done", ["done"], "committed"],
];
const WAITING = ["proposed", "needs_info", "plan_review", "review"];
const RUNNING = ["triaging", "building", "merging", "landing"];

function line(counts) {
  return h("div", { class: "line" }, STATIONS.map(([label, states, caption]) => {
    const total = states.reduce((sum, state) => sum + (counts[state] ?? 0), 0);
    const tone = states.some((state) => RUNNING.includes(state) && counts[state]) ? "running"
      : states.some((state) => WAITING.includes(state) && counts[state]) ? "waiting"
      : label === "Done" && total ? "finished"
      : total ? "busy" : "";
    return h("a", { class: `station ${tone}`, href: "#/issues", title: caption }, h("span", { class: "lamp" }, total), h("b", {}, label));
  }));
}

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
  const [status, activity] = await Promise.all([api("/status"), api("/activity")]);
  ui.status = status;
  paint([status, activity], () => {
    const other = [["attention", "need attention"], ["rejected", "rejected"], ["reverted", "reverted"]]
      .filter(([state]) => status.counts[state]).map(([state, label]) => `${status.counts[state]} ${label}`);
    return [
      h("div", { class: "head" },
        h("h1", {}, "Floor"),
        h("a", { class: "button primary", href: "#/issues", onclick: () => { ui.newIssue = true; } }, "New issue")),
      oneBanner(banners()),
      h("section", { class: "panel" }, line(status.counts),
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
