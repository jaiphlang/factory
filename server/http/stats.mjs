// GET /api/stats: run and end-to-end times from the ledger's logs, never git.
// Cached for a minute so the Floor tab is cheap; /api/status and the tick
// do not scan these files.

import { buildStats } from "../core/stats.mjs";

const TTL = 60_000;
const cache = new Map();
let nowFn = () => Date.now();

export function resetStatsCache() {
  cache.clear();
}

export function setStatsNow(fn) {
  nowFn = fn ?? (() => Date.now());
}

function windowHours(raw) {
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours <= 0) return 24;
  return hours;
}

export async function statsFromLedger(store, { now = Date.now(), hours = 24 } = {}) {
  return buildStats({
    history: await store.logRows("history"),
    runs: await store.logRows("runs"),
    dispatch: await store.logRows("dispatch"),
  }, { now, hours });
}

export async function statsRoutes(ctx, { method, head, url, send }) {
  if (head !== "stats" || method !== "GET") return false;
  const hours = windowHours(url.searchParams.get("hours"));
  const dir = ctx.store.dir;
  const now = nowFn();
  const key = `${dir}\0${hours}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL) return send(200, hit.body);
  const body = await statsFromLedger(ctx.store, { now, hours });
  cache.set(key, { at: now, body });
  return send(200, body);
}
