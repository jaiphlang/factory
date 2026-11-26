// /llms.txt tells an agent how to drive the factory over HTTP. It must stay
// true to the router: every action and route it names exists, it is served
// as text without a token, and it carries no secret.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { createHandler } from "../server/http/index.mjs";
import { PRIORITIES } from "../server/core/priority.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const llms = read("web/llms.txt");
const server = ["server/factory/actions.mjs", "server/http/issues.mjs"].map(read).join("\n");
const api = read("docs/api.md");

test("every action llms.txt lists is one the server handles", () => {
  const section = llms.slice(llms.indexOf("## Act on an issue"), llms.indexOf("## Run the factory"));
  const actions = [...section.matchAll(/^- `([a-z_]+)`(?:, `([a-z_]+)`)*(?:, `([a-z_]+)`)?/gm)]
    .flatMap((match) => [...match[0].matchAll(/`([a-z_]+)`/g)].map((item) => item[1]));
  assert.ok(actions.length >= 12, `found ${actions.join(", ")}`);
  for (const action of actions) assert.match(server, new RegExp(`"${action}"`), `the server handles ${action}`);
});

test("every route llms.txt uses is in the API reference", () => {
  const routes = new Set([...llms.matchAll(/\$F(\/api\/[a-z/]+)/g)].map((match) => match[1].replace(/\/I-\d+/, "/<id>").replace(/\/$/, "")));
  assert.ok(routes.size >= 10);
  for (const route of routes) {
    const generic = route.replace(/^\/api\/issues\/<id>/, "/api/issues/<id>").replace(/\/api\/files\/saves$/, "/api/files/saves/<run_id>");
    assert.ok(api.includes(generic.replace(/\/$/, "")), `docs/api.md documents ${generic}`);
  }
});

test("the priorities llms.txt names are the factory's", () => {
  for (const priority of PRIORITIES) assert.ok(llms.includes(`\`${priority}\``), `llms.txt names ${priority}`);
});

test("llms.txt is served as text without a token and holds no secret", async () => {
  const webDir = new URL("../web", import.meta.url).pathname;
  const handle = createHandler({ config: { token: "secret-token", host: "127.0.0.1", port: 7433, publicHosts: [] } }, { webDir });
  const chunks = [];
  let head = null;
  const response = {
    headersSent: false,
    writeHead(status, headers) { head = { status, headers }; this.headersSent = true; },
    write(chunk) { chunks.push(Buffer.from(chunk)); return true; },
    end(chunk) { if (chunk) chunks.push(Buffer.from(chunk)); this.done?.(); },
    on() { return this; }, once() { return this; }, emit() { return true; },
  };
  const finished = new Promise((resolve) => { response.done = resolve; });
  await handle({ method: "GET", url: "/llms.txt", headers: { host: "127.0.0.1:7433" } }, response);
  await finished;
  assert.equal(head.status, 200);
  assert.match(head.headers["content-type"], /^text\/plain/);
  const body = Buffer.concat(chunks).toString("utf8");
  assert.equal(body, llms);
  assert.doesNotMatch(body, /secret-token/);
});
