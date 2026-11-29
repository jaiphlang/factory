// How long something took or has been running: static formatters, and one
// 1s timer that updates every <time data-live> in the view without redrawing.
// The timer pauses while the tab is hidden and stops when none remain.

import { h, relative } from "./dom.js";

export function ago(iso) {
  if (!iso) return "";
  const seconds = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 0) return until(iso);
  if (seconds < 45) return "just now";
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

export function until(iso) {
  const seconds = Math.round((Date.parse(iso) - Date.now()) / 1000);
  if (seconds < 60) return "in under a minute";
  if (seconds < 3600) return `in ${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `in ${Math.round(seconds / 3600)}h`;
  return `in ${Math.round(seconds / 86400)}d`;
}

export function clock(iso) {
  return iso ? new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
}

// Run-level times come from journal timestamps, which have one-second
// resolution, so a zero difference means "under a second", not "instant".
export function span(startIso, endIso) {
  const ms = Date.parse(endIso) - Date.parse(startIso);
  return ms < 1000 ? "under 1s" : took(ms);
}

export function took(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3600000) return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
  return `${Math.floor(ms / 3600000)}h ${Math.floor((ms % 3600000) / 60000)}m`;
}

// Floor stats: minutes from GET /api/stats, as 4.3m, 12m, 13.3h.
export function formatMinutes(minutes) {
  if (minutes == null || !Number.isFinite(minutes)) return "—";
  if (minutes < 10) return `${minutes.toFixed(1)}m`;
  if (minutes < 120) return `${Math.round(minutes)}m`;
  return `${(minutes / 60).toFixed(1)}h`;
}

let timer = 0;
let watching = false;

function hidden() {
  return document.hidden === true || document.visibilityState === "hidden";
}

function nodes() {
  return document.getElementById("view")?.querySelectorAll?.("[data-live]") ?? [];
}

function label(iso, kind) {
  if (kind === "ago") return ago(iso);
  if (kind === "relative") return relative(iso);
  const start = Date.parse(iso);
  if (!Number.isFinite(start)) return "";
  return took(Math.max(0, Date.now() - start));
}

function tick() {
  const list = nodes();
  if (!list.length) {
    stopLive();
    return;
  }
  if (hidden()) return;
  for (const node of list) {
    node.textContent = label(node.getAttribute("datetime"), node.getAttribute("data-live"));
  }
}

function onVis() {
  if (hidden()) pause();
  else if (nodes().length) {
    tick();
    arm();
  }
}

function pause() {
  if (!timer) return;
  clearInterval(timer);
  timer = 0;
}

function listen(on) {
  const fn = on ? "addEventListener" : "removeEventListener";
  if (typeof document[fn] === "function") document[fn]("visibilitychange", onVis);
}

function arm() {
  if (!watching) {
    listen(true);
    watching = true;
  }
  if (timer || hidden()) return;
  timer = setInterval(tick, 1000);
  timer.unref?.();
}

export function stopLive() {
  pause();
  if (!watching) return;
  listen(false);
  watching = false;
}

export function syncLive() {
  if (nodes().length) arm();
  else stopLive();
}

export function live(iso, kind = "took") {
  if (!iso || !Number.isFinite(Date.parse(iso))) return "";
  const node = h("time", { datetime: iso, "data-live": kind });
  node.textContent = label(iso, kind);
  arm();
  return node;
}
