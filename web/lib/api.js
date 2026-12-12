// Calls to the factory's API.

import { clearPageError, pageError, toast } from "./dom.js";
import { holdPaint, hooks } from "./state.js";

export class Unauthorized extends Error {}

// A GET the cache does not hold, asked for while drawing from the cache only.
export class NotCached extends Error {}

// The last answer to each GET, oldest first: path → { data, at }. Views draw
// from it at once and the network answer replaces it (stale-while-revalidate).
const CACHE_MAX = 64;
const cache = new Map();
// GETs on the wire, so two views asking for the same path share one request.
const inflight = new Map();
// Bumped by every write: a GET that started before it is not cached.
let generation = 0;
// Set while fromCache() runs a view: how a GET is answered then.
let policy = null;

// Runs `draw` with each GET answered from a cached answer at most `maxAge` ms
// old. On a miss, `strict` rejects with NotCached; otherwise the GET goes to
// the network. Resolves to the age in ms of the oldest cached answer used.
// A miss fails the strict pass even when the view caught it.
export async function fromCache(draw, { maxAge = Infinity, strict = true } = {}, now = Date.now()) {
  const own = { maxAge, strict, now, oldest: now, missed: "" };
  policy = own;
  try {
    await draw();
    if (own.missed) throw new NotCached(own.missed);
    return now - own.oldest;
  } finally {
    if (policy === own) policy = null;
    holdPaint(false);
  }
}

export function api(path, body) {
  if (body !== undefined) {
    // A write can change any answer: drop them all.
    generation += 1;
    cache.clear();
    inflight.clear();
    return request(path, body);
  }
  const hit = cache.get(path);
  if (policy) {
    if (hit && policy.now - hit.at <= policy.maxAge) {
      policy.oldest = Math.min(policy.oldest, hit.at);
      return Promise.resolve(hit.data);
    }
    if (policy.strict) {
      policy.missed ||= path;
      holdPaint(true);
      return Promise.reject(new NotCached(path));
    }
  }
  if (inflight.has(path)) return inflight.get(path);
  const started = generation;
  const pending = request(path).then((data) => {
    if (started === generation) {
      cache.delete(path);
      cache.set(path, { data, at: Date.now() });
      if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    }
    return data;
  }).finally(() => {
    if (inflight.get(path) === pending) inflight.delete(path);
  });
  inflight.set(path, pending);
  return pending;
}

// A GET that always asks the server and is not cached: polls for a run's
// progress and searches, whose answers change from one call to the next.
export function live(path) {
  return request(path);
}

// How long the page waits: for the answer to a GET, and for a save run (a
// poll every savePollMs, at most saveTries times). Tests shorten them.
export const timing = { answerMs: 20000, savePollMs: 500, saveTries: 120 };

async function request(path, body) {
  // A GET that gets no answer gives up, so a factory that stopped answering
  // cannot hold the page's polling or a save's wait for good. A write may
  // rightly take longer (an upload, a fetch from GitHub), so it is not cut off.
  const abort = body === undefined ? new AbortController() : null;
  const timer = abort ? setTimeout(() => abort.abort(), timing.answerMs) : null;
  let response;
  let text;
  try {
    response = await fetch(`/api${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: abort?.signal,
    });
    text = await response.text();
  } catch (error) {
    if (abort?.signal.aborted) throw new Error(`The factory did not answer within ${Math.round(timing.answerMs / 1000)} seconds`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    // Plain-text endpoints (a patch) return text.
  }
  if (response.status === 401) throw new Unauthorized();
  if (!response.ok) throw Object.assign(new Error(data?.error ?? `request failed (${response.status})`), { status: response.status });
  return data;
}

// Runs an action, says how it went, and redraws.
export async function attempt(work, done) {
  clearPageError();
  try {
    await work();
    if (done) toast(done);
    await hooks.refresh(true);
    return true;
  } catch (error) {
    if (error instanceof Unauthorized) hooks.login();
    else pageError(error.message);
    return false;
  }
}

// Waits for a save run (a commit to the factory's clone) and returns its
// record: { status: "succeeded" | "failed" | …, error }.
export async function awaitSave(runId) {
  let record = { status: "running" };
  for (let tries = 0; tries < timing.saveTries && record.status === "running"; tries += 1) {
    await new Promise((next) => setTimeout(next, timing.savePollMs));
    record = await live(`/files/saves/${runId}`);
  }
  return record;
}

// A change to .jaiph is a commit made by a run. Starts it, waits for the
// run, and says how it ended. Returns true when it was committed. However it
// ends, `busy` is cleared and the page is drawn again.
export async function commitChange(path, body, done, busy = () => {}) {
  clearPageError();
  let started = false;
  try {
    const { run_id: runId } = await api(path, body);
    started = true;
    busy(true);
    hooks.refresh(true);
    const record = await awaitSave(runId);
    if (record.status === "succeeded") toast(done);
    else if (record.status === "running") pageError("Still saving after a minute. The change may still be saved; this page shows it when it is.");
    else pageError(`Not saved: ${String(record.error ?? record.status).split("\n").slice(0, 6).join(" ")}`);
    return record.status === "succeeded";
  } catch (error) {
    if (error instanceof Unauthorized) hooks.login();
    // The run started, so the change may land even though the wait failed.
    else if (started) pageError("The factory stopped answering while saving. The change may still be saved; this page shows it when the factory answers again.");
    else pageError(error.message);
    return false;
  } finally {
    busy(false);
    hooks.refresh(true);
  }
}
