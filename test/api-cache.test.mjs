// The UI's answer cache (web/lib/api.js): one request per path in flight,
// draws from cached answers, and no reuse across a write.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

globalThis.document = { getElementById: () => null };

const calls = [];
let answers = {};
globalThis.fetch = async (url, options = {}) => {
  calls.push(`${options.method ?? "GET"} ${url}`);
  await new Promise((done) => setTimeout(done, 1));
  const body = answers[url] ?? { url };
  return { status: 200, ok: true, text: async () => JSON.stringify(body) };
};

const { NotCached, api, fromCache } = await import("../web/lib/api.js");
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the same GET in flight is sent once", async () => {
  calls.length = 0;
  const [a, b] = await Promise.all([api("/same"), api("/same")]);
  assert.deepEqual(a, b);
  assert.deepEqual(calls, ["GET /api/same"]);
});

test("a draw from the cache sends nothing, and a miss fails it", async () => {
  await api("/status");
  calls.length = 0;
  const age = await fromCache(async () => assert.deepEqual(await api("/status"), { url: "/api/status" }));
  assert.ok(age >= 0);
  assert.deepEqual(calls, []);
  await assert.rejects(fromCache(() => api("/never")), NotCached);
  // A miss the view catches still fails the draw.
  await assert.rejects(fromCache(() => api("/never").catch(() => null)), NotCached);
  assert.deepEqual(calls, []);
});

test("a lenient draw reuses recent answers and fetches only the rest", async () => {
  await api("/recent");
  calls.length = 0;
  await fromCache(async () => { await api("/recent"); await api("/missing"); }, { maxAge: 60_000, strict: false });
  assert.deepEqual(calls, ["GET /api/missing"]);
  calls.length = 0;
  await fromCache(() => api("/recent"), { maxAge: -1, strict: false });
  assert.deepEqual(calls, ["GET /api/recent"]);
});

test("a write drops every cached answer, and a GET from before it is not kept", async () => {
  answers = { "/api/issues": { version: 1 } };
  await api("/issues");
  const before = api("/issues/I-1");
  await api("/issues/I-1/action", { action: "approve" });
  await before;
  await assert.rejects(fromCache(() => api("/issues")), NotCached);
  await assert.rejects(fromCache(() => api("/issues/I-1")), NotCached);
  answers = { "/api/issues": { version: 2 } };
  assert.deepEqual(await api("/issues"), { version: 2 });
  answers = {};
});

test("changes only the page knows about redraw from the cache; writes refresh", async () => {
  const app = read("web/app.js");
  assert.match(app, /hashchange", \(\) => refresh\(true, "navigate"\)/);
  assert.match(read("web/lib/state.js"), /redraw: \(\) => hooks\.refresh\(true, "redraw"\)/);
  // The legend link, New issue, list filters and tabs never ask the server.
  assert.match(read("web/views/chrome.js"), /legend\(issues, redraw = \(\) => hooks\.redraw\(\)\)/);
  assert.match(read("web/views/commands.js"), /hooks\.redraw\(\)/);
  assert.doesNotMatch(read("web/views/issues.js"), /hooks\.refresh/);
  assert.doesNotMatch(read("web/views/runs.js"), /hooks\.refresh/);
  // After a write the next draw asks the network.
  assert.match(read("web/lib/api.js"), /await work\(\);[\s\S]*await hooks\.refresh\(true\);/);
});

test("polls and searches always ask the server, even while a view draws from the cache", async () => {
  const { live } = await import("../web/lib/api.js");
  await api("/files/saves/r1");
  calls.length = 0;
  await fromCache(async () => { await live("/files/saves/r1"); await live("/search?q=x"); });
  assert.deepEqual(calls, ["GET /api/files/saves/r1", "GET /api/search?q=x"]);
  for (const path of ["web/lib/api.js", "web/views/flows.js"]) assert.match(read(path), /live\(`\/files\/saves\//);
  assert.match(read("web/views/assistant.js"), /live\(`\/assistant\//);
  assert.match(read("web/views/palette.js"), /live\(`\/search\?q=/);
});
