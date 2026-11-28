// What the watchdog sees, what it and the doctor did, and why nothing runs.

import { emptyState, h } from "../lib/dom.js";
import { ago, byName } from "../lib/format.js";
import { forgetSignature, hooks } from "../lib/state.js";

// The release banner is drawn with the health banner in the shared banner area.
export { releaseBanner } from "./release.js";

// A banner for the newest intervention, for an hour; null before and after.
const BANNER_MS = 60 * 60000;

// A dismissal is kept in this browser, keyed by the notice; when storage is
// blocked it lasts until reload.
const DISMISSED_KEY = "jaiph-dismissed-notice";
let dismissedHere = "";

const noticeKey = (entry) => `${entry.at} ${entry.text}`;

function dismissedNotice() {
  try { return localStorage.getItem(DISMISSED_KEY) ?? dismissedHere; } catch (error) { return dismissedHere; }
}

function dismiss(entry) {
  dismissedHere = noticeKey(entry);
  try { localStorage.setItem(DISMISSED_KEY, dismissedHere); } catch (error) { /* Storage can be blocked; the dismissal lasts until reload. */ }
  forgetSignature();
  hooks.refresh();
}

export function healthBanner(status) {
  const last = status.health?.interventions?.[0];
  if (!last || Date.now() - Date.parse(last.at) > BANNER_MS) return null;
  if (dismissedNotice() === noticeKey(last)) return null;
  return h("div", { class: "banner", role: "status" },
    last.issue ? [h("a", { href: `#/issue/${last.issue}` }, last.issue), " "] : null,
    `${last.text} (${byName(last.by)}, ${ago(last.at)}) `,
    h("button", { class: "small", onclick: () => dismiss(last) }, "Dismiss"));
}

// "paused for 52 minutes (machine asleep); stall checks resumed at 20:05",
// or "resume at" while the grace period runs; "" when no pause is known.
export function pauseLine(pause) {
  if (!pause) return "";
  const at = new Date(pause.grace_end);
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const length = pause.minutes === 1 ? "1 minute" : `${pause.minutes} minutes`;
  return `paused for ${length} (machine asleep); stall checks ${at > Date.now() ? "resume" : "resumed"} at ${time}`;
}

export function healthPanel(status) {
  if (!status.health) return null;
  const { findings, interventions, idle, pause } = status.health;
  return h("section", { class: "panel" }, h("h2", {}, "Health"),
    findings.length
      ? h("ul", { class: "feed activity" }, findings.map((finding) =>
          h("li", { class: "plain" }, h("span", { class: "feed-what" },
            h("span", { class: "feed-text" }, finding.text, h("span", { class: "muted" }, ` · since ${ago(finding.since)}`))))))
      : emptyState("The watchdog sees nothing wrong."),
    h("p", { class: "muted gap-top" }, "Dr. Watson, an agent that diagnoses hung runs, looks at the runs the watchdog flags."),
    pause ? h("p", { class: "muted gap-top" }, pauseLine(pause)) : null,
    idle ? h("p", { class: "muted gap-top" }, idle.text) : null,
    interventions.length
      ? h("ul", { class: "feed activity gap-top" }, interventions.map((entry) =>
          h("li", { class: entry.issue ? "" : "plain" },
            entry.issue ? h("a", { class: "id", href: `#/issue/${entry.issue}` }, entry.issue) : null,
            h("span", { class: "feed-what" },
              h("span", { class: entry.issue ? "feed-meta muted" : "feed-text" }, `${entry.text} · ${byName(entry.by)} · ${ago(entry.at)}`)))))
      : null);
}
