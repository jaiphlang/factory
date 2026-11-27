// Schedules through the control API: adding, changing and removing one is a
// commit to factory.json; a schedule runs a def of the workflows on the
// worker it names, and the shipped run_command example runs a shell command
// in a scratch clone.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { api, app, git, inClone, useFactory, waitFor } from "./harness.mjs";

useFactory();

const FILE = ".jaiph/factory/factory.json";
const inFile = () => JSON.parse(readFileSync(inClone(FILE), "utf8")).schedules;
const listed = async () => (await api("/api/schedules")).json.schedules;
const one = async (id) => (await listed()).find((schedule) => schedule.id === id);

// A change is a save run: wait for it to land.
async function change(path, body) {
  const started = await api(path, body);
  if (started.status !== 202) return started;
  const record = await waitFor("the schedule to be saved", async () => {
    const state = (await api(`/api/files/saves/${started.json.run_id}`)).json;
    return state.status === "running" ? null : state;
  });
  assert.equal(record.status, "succeeded", record.error);
  return { status: 200, json: record };
}

async function runNow(id) {
  const before = (await one(id)).last?.run_id;
  const started = await api(`/api/schedules/${id}/run`, {});
  assert.equal(started.status, 202, JSON.stringify(started.json));
  const last = await waitFor(`schedule ${id} to finish`, async () => {
    const schedule = await one(id);
    return !schedule.running && schedule.last && schedule.last.run_id !== before ? schedule.last : null;
  });
  assert.equal(last.run_id, started.json.run_id);
  return last;
}

test("schedules from an existing factory.json load unchanged", async () => {
  const security = await one("security");
  assert.equal(security.def, "security_audit");
  assert.deepEqual(security.args, { profile: "quick", budget: "4", scope: "whole repository" });
  assert.equal(security.worker, undefined, "the agent worker is the default");
  assert.equal(security.enabled, true);
});

test("a command runs through the shipped run_command def: in a scratch clone on the agent worker, free, and in the run history", async () => {
  assert.equal(app.workers.roleOf("run_command"), "agent", "a schedule runs where agents run unless it names the host");
  const command = "test -f README.md && touch made-by-command && echo \"out-$((40 + 2))\" && echo \"token=${GITHUB_TOKEN:-none}\"";
  await change("/api/schedules", { id: "nightly", title: "Nightly", cron: "0 3 * * *", def: "run_command", args: { command } });
  assert.deepEqual(inFile().find((entry) => entry.id === "nightly"), { id: "nightly", title: "Nightly", cron: "0 3 * * *", def: "run_command", args: { command } });
  const schedule = await one("nightly");
  assert.equal(schedule.def, "run_command");
  assert.deepEqual(schedule.args, { command });
  assert.ok(schedule.next_run_at);

  const last = await runNow("nightly");
  assert.equal(last.status, "succeeded", last.summary);
  assert.match(last.summary, /out-42/);
  assert.match(last.summary, /token=none/, "the command gets no tracker token");
  assert.ok(!existsSync(inClone("made-by-command")), "the command does not write to the clone");

  const dispatch = app.store.dispatches().find((entry) => entry.run_id === last.run_id);
  assert.equal(dispatch.def, "run_command");
  assert.equal(dispatch.schedule, "nightly");
  assert.equal(dispatch.kind, "system", "a def that takes no readings uses no agent budget");
  const { runs } = (await api("/api/runs?limit=200")).json;
  assert.ok(runs.some((run) => run.run_id === last.run_id && run.def === "run_command"), "the run is in the run history");
  const { events } = (await api("/api/activity")).json;
  assert.ok(events.some((event) => event.run_id === last.run_id && /nightly/.test(event.text)));
});

test("a failing command fails its run", async () => {
  await change("/api/schedules", { id: "broken", cron: "0 3 * * *", def: "run_command", args: { command: "echo nope; exit 3" }, enabled: false });
  const last = await runNow("broken");
  assert.equal(last.status, "failed");
  assert.match(last.summary, /nope/);
  await change("/api/schedules/broken", { id: "still-broken" });
  assert.equal((await one("still-broken")).last.run_id, last.run_id, "the last run moves with a rename");
});

test("a flow schedule is added with its args and still runs as an audit", async () => {
  await change("/api/schedules", { id: "health", title: "Code health", cron: "0 5 * * 6", def: "code_health", args: { focus: "src/" } });
  const schedule = await one("health");
  assert.equal(schedule.def, "code_health");
  assert.deepEqual(schedule.args, { focus: "src/" });
  const last = await runNow("health");
  assert.equal(last.status, "succeeded", last.summary);
  assert.equal(typeof last.findings, "number");
});

test("an edit changes id, title, cron, def and worker", async () => {
  await change("/api/schedules", { id: "edit-me", cron: "0 1 * * *", def: "run_command", args: { command: "true" } });
  await change("/api/schedules/edit-me", { id: "edited", title: "Edited", cron: "15 2 * * 1-5", def: "docs_parity", args: { docs_paths: "README.md" } });
  assert.equal(await one("edit-me"), undefined);
  let schedule = await one("edited");
  assert.deepEqual([schedule.title, schedule.cron, schedule.def], ["Edited", "15 2 * * 1-5", "docs_parity"]);
  assert.deepEqual(schedule.args, { docs_paths: "README.md" });

  await change("/api/schedules/edited", { def: "run_command", args: { command: "echo back" }, worker: "host" });
  schedule = await one("edited");
  assert.deepEqual([schedule.def, schedule.args, schedule.worker], ["run_command", { command: "echo back" }, "host"]);
  assert.deepEqual(inFile().find((entry) => entry.id === "edited"), { id: "edited", cron: "15 2 * * 1-5", def: "run_command", args: { command: "echo back" }, title: "Edited", worker: "host" });
  const last = await runNow("edited");
  assert.equal(last.status, "succeeded", last.summary);
  const dispatch = app.store.dispatches().find((entry) => entry.run_id === last.run_id);
  assert.equal(dispatch.kind, "system");
  assert.equal(app.store.state.schedules.edited.last.run_id, last.run_id);

  await change("/api/schedules/edited", { worker: "agent" });
  assert.equal((await one("edited")).worker, undefined, "back to the default");
  await change("/api/schedules/edited", { enabled: false });
  assert.equal((await one("edited")).enabled, false);
});

test("a delete removes the schedule from factory.json", async () => {
  await change("/api/schedules", { id: "doomed", cron: "0 1 * * *", def: "run_command", args: { command: "true" } });
  await change("/api/schedules/doomed/delete", {});
  assert.equal(await one("doomed"), undefined);
  assert.equal(inFile().some((entry) => entry.id === "doomed"), false);
  assert.ok(await one("security"), "the others stay");
  assert.equal((await api("/api/schedules/doomed/delete", {})).status, 404);
});

test("invalid schedules are refused with a message and change nothing", async () => {
  const before = readFileSync(inClone(FILE), "utf8");
  const refused = async (path, body, pattern, status = 409) => {
    const response = await api(path, body);
    assert.equal(response.status, status, `${JSON.stringify(body)}: ${JSON.stringify(response.json)}`);
    assert.match(response.json.error, pattern);
  };
  const base = { id: "bad", cron: "0 3 * * *" };
  const run = { def: "run_command", args: { command: "true" } };
  await refused("/api/schedules", { ...base, cron: "0 3 * *", ...run }, /schedule "bad" cron: .*5 fields/);
  await refused("/api/schedules", { ...base, cron: "61 3 * * *", ...run }, /minute field out of range/);
  await refused("/api/schedules", { ...base, cron: "0 3 * 13 *", ...run }, /month field out of range/);
  await refused("/api/schedules", { ...base, id: "security", ...run }, /a schedule "security" already exists/);
  await refused("/api/schedules/nightly", { id: "security" }, /a schedule "security" already exists/);
  await refused("/api/schedules", { ...base, def: "no_such_flow" }, /unknown flow "no_such_flow"/);
  await refused("/api/schedules", { ...base, def: "sync", args: {} }, /a schedule cannot run it/);
  await refused("/api/schedules", { ...base, def: "code_health", args: { nope: "1" } }, /takes no nope/);
  await refused("/api/schedules", { ...base, command: "true" }, /unknown schedule field: command/);
  await refused("/api/schedules", { ...base }, /needs def/);
  await refused("/api/schedules", { ...base, ...run, worker: "moon" }, /worker must be "agent" or "host"/);
  await refused("/api/schedules", { ...base, id: "Bad Id", ...run }, /schedule id must be/);
  await refused("/api/schedules", { ...base, ...run, shell: "zsh" }, /unknown schedule field: shell/);
  await refused("/api/schedules/missing", { cron: "0 1 * * *" }, /unknown schedule: missing/, 404);
  assert.equal(readFileSync(inClone(FILE), "utf8"), before);
});

test("the list names the flows a schedule may run and whether each calls an agent; the factory names none of them", async () => {
  const { flows, commands } = (await api("/api/schedules")).json;
  assert.equal(commands, undefined, "commands are a def like any other");
  const names = flows.map((flow) => flow.name);
  assert.ok(names.includes("security_audit"));
  assert.ok(names.includes("import_github_issues"), "the factory does not know the import: any def may be scheduled");
  for (const host of ["save_files", "capacity", "validate_landed"]) assert.ok(!names.includes(host), `${host} writes to the clone`);
  for (const rewrite of ["sync", "undo"]) assert.ok(!names.includes(rewrite), `${rewrite} moves the clone: never on a schedule`);
  assert.equal(app.workers.roleOf("import_github_issues"), "agent", "the factory does not know the import: its schedule names the host");
  assert.ok(flows.find((flow) => flow.name === "security_audit").params.includes("profile"));
  assert.equal(flows.find((flow) => flow.name === "security_audit").agent, true);
  assert.equal(flows.find((flow) => flow.name === "run_command").agent, false);
});

test("the chaos check is added through the API as a flow schedule, disabled, and it is an audit def", async () => {
  const { flows } = (await api("/api/schedules")).json;
  assert.deepEqual(flows.find((flow) => flow.name === "chaos_check")?.params, ["readings"]);
  await change("/api/schedules", { id: "chaos", title: "Chaos run", cron: "0 4 * * 0", def: "chaos_check", args: {}, enabled: false });
  assert.deepEqual(inFile().find((entry) => entry.id === "chaos"), { id: "chaos", title: "Chaos run", cron: "0 4 * * 0", def: "chaos_check", args: {}, enabled: false });
  const schedule = await one("chaos");
  assert.equal(schedule.enabled, false);
  assert.equal(app.workers.roleOf("chaos_check"), "agent", "the agent step runs where agents run; in a container the flow skips itself");
});

test("a Ship schedule is suggested disabled, takes no args, and runs the ship flow through the Ship queue", async () => {
  const { flows, suggestions } = (await api("/api/schedules")).json;
  assert.deepEqual(flows.find((flow) => flow.name === "ship")?.params, [], "the factory passes your checkout and branch");
  assert.equal(app.workers.roleOf("ship"), "host");
  const suggested = suggestions.find((entry) => entry.def === "ship");
  assert.deepEqual(suggested, { id: "ship", title: "Ship every hour", cron: "0 * * * *", def: "ship", args: {}, enabled: false });
  const response = await api("/api/schedules", { ...suggested, args: { target: "/etc" } });
  assert.equal(response.status, 409);
  assert.match(response.json.error, /"ship" takes no target; it takes nothing/);
  await change("/api/schedules", suggested);
  assert.equal((await one("ship")).enabled, false);

  // The saves are commits in the clone your checkout does not have yet.
  const started = await api("/api/schedules/ship/run", {});
  assert.equal(started.status, 202);
  assert.deepEqual(started.json, { queued: true }, "queued like the Ship button, so no run id yet");
  const last = await waitFor("the Ship schedule to finish", async () => {
    const schedule = await one("ship");
    return !schedule.running && schedule.last ? schedule.last : null;
  });
  assert.equal(last.status, "succeeded", last.summary);
  const head = git("rev-parse", "HEAD");
  assert.equal(last.summary, `shipped to ${head.slice(0, 10)}: Pulled ${head} into your checkout.`);
  assert.equal(head, app.repo.head(), "your checkout is at the clone's commit");
  assert.ok(app.store.dispatches().some((entry) => entry.def === "ship" && entry.schedule === "ship" && entry.run_id === last.run_id), "the ship def ran, for the schedule");
});
