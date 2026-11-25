// Calls to the factory's API.

import { clearPageError, pageError, toast } from "./dom.js";
import { hooks } from "./state.js";

export class Unauthorized extends Error {}

export async function api(path, body) {
  const response = await fetch(`/api${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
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
  for (let tries = 0; tries < 120 && record.status === "running"; tries += 1) {
    await new Promise((next) => setTimeout(next, 500));
    record = await api(`/files/saves/${runId}`);
  }
  return record;
}

// A change to .jaiph is a commit made by a run. Starts it, waits for the
// run, and says how it ended. Returns true when it was committed.
export async function commitChange(path, body, done, busy = () => {}) {
  clearPageError();
  try {
    const { run_id: runId } = await api(path, body);
    busy(true);
    hooks.refresh(true);
    const record = await awaitSave(runId);
    if (record.status === "succeeded") toast(done);
    else pageError(`Not saved: ${String(record.error ?? record.status).split("\n").slice(0, 6).join(" ")}`);
    return record.status === "succeeded";
  } catch (error) {
    if (error instanceof Unauthorized) hooks.login();
    else pageError(error.message);
    return false;
  } finally {
    busy(false);
    hooks.refresh(true);
  }
}
