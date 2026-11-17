// The floor: where every issue is on the line, what waits for you, what is
// running, and what has landed.

import { api, attempt } from "../lib/api.js";
import { h } from "../lib/dom.js";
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
    const tone = tones.includes("running") ? "running" : tones.includes("yours") ? "waiting"
      : station.key === "done" && here.length ? "finished" : here.length ? "busy" : "";
    const building = here.filter((issue) => issue.state === "building").length;
    const caption = station.key === "build" && here.length ? `${building} of ${policy.max_parallel_builds} building` : station.caption;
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
      ? [h("p", {}, chip(`${clone.ahead} commit(s) ahead of your ${status.base_branch}`, "you")),
          h("p", { class: "muted" }, "The factory commits to its own clone, never to your checkout. Pull when you want the work:"),
          h("pre", {}, `git pull ${clone.path} ${status.base_branch}`),
          h("div", { class: "row", style: "margin-top:10px" },
            h("button", { class: "go small", disabled: clone.busy, onclick: () => attempt(() => api("/clone/pull", {}), "Fast-forwarding your checkout") }, "Pull into my checkout"),
            h("span", { class: "muted" }, "Fast-forward only."))]
      : h("p", { class: "muted", style: "margin:0" }, "Your checkout has everything the factory has landed."),
    clone.pull && !clone.pull.ok ? h("p", { style: "margin:10px 0 0" }, chip("pull refused", "bad"), " ", clone.pull.error) : null,
    clone.needs_sync && !clone.sync_error ? h("p", { class: "muted", style: "margin:10px 0 0" }, "Your branch has new commits; the clone takes them before the next merge.") : null);
}

export async function floorView() {
  const [status, activity, { issues }] = await Promise.all([api("/status"), api("/activity"), api("/issues")]);
  ui.status = status;
  paint([status, activity, issues.map((issue) => [issue.id, issue.state, issue.after])], () => {
    const other = [["attention", "need attention"], ["rejected", "rejected"], ["reverted", "reverted"]]
      .filter(([state]) => status.counts[state]).map(([state, label]) => `${status.counts[state]} ${label}`);
    return [
      h("div", { class: "head" },
        h("div", {}, h("h1", {}, "Floor"), h("p", {}, "Issues move left to right. Select a station to see its issues.")),
        h("a", { class: "button primary", href: "#/issues", onclick: () => { ui.newIssue = true; } }, "New issue")),
      banners(),
      h("section", { class: "panel" }, line(issues, status.policy), legend(),
        other.length ? h("p", { class: "muted", style: "margin:8px 0 0;text-align:center" }, other.join(" · ")) : null),
      h("div", { class: "grid cols-2" },
        h("div", { class: "stack" },
          h("section", { class: "panel" }, h("h2", {}, `Needs you (${status.needs_you.length})`),
            status.needs_you.length ? h("div", { class: "list" }, status.needs_you.map(issueItem)) : h("div", { class: "empty" }, "Nothing is waiting for you.")),
          h("section", { class: "panel" }, h("h2", {}, "Activity"),
            activity.events.length
              ? h("ul", { class: "feed" }, activity.events.slice(0, 25).map((event) =>
                  h("li", {}, h("span", { class: "pin" }),
                    h("span", { class: "what" }, event.issue ? [h("a", { href: `#/issue/${event.issue}` }, event.issue), " "] : null, event.text,
                      h("span", { class: "muted" }, ` · ${event.by} · ${ago(event.at)}`)))))
              : h("div", { class: "empty" }, "No activity yet. Add an issue."))),
        h("div", { class: "stack" },
          h("section", { class: "panel" }, h("h2", {}, `Running now (${status.in_flight.length})`),
            status.in_flight.length
              ? h("div", { class: "list" }, status.in_flight.map((entry) =>
                  h("a", { class: "item", href: entry.key ? `#/run/${encodeURIComponent(entry.key)}` : "#/runs" },
                    h("span", { class: "id" }, entry.issue ?? entry.schedule ?? entry.connector ?? "—"),
                    h("span", {}, h("div", { class: "title mono" }, entry.def), h("div", { class: "sub" }, `started ${ago(entry.started_at)}`)),
                    chip("running", "run", true))))
              : h("p", { class: "muted", style: "margin:0" }, "Nothing is running.")),
          landed(status),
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
      h("div", { class: "muted", style: "margin-top:4px;font-size:12px;overflow-wrap:anywhere" }, last.detail || "The usage probe failed.")];
  }
  return [chip(`session ${last.session}%`, last.ok ? "ok" : "bad"), " ",
    last.week !== null ? chip(`week ${last.week}%`, last.week > usage.threshold ? "bad" : "") : null,
    h("span", { class: "muted" }, ` read ${ago(last.at)}`)];
}
