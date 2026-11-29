// The UI token end to end: init stores it outside the repository, start
// requires it and prints its login link once, FACTORY_TOKEN=off and an
// install from before the stored token run without one and say so, and Set
// a token guards such an install. No API answer and no later log has it.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { start } from "../server/main.mjs";
import { home, settings } from "./harness.mjs";
import { installStubFlows } from "./stub-flows.mjs";

const repo = mkdtempSync(join(tmpdir(), "factory-token-"));
const scratch = mkdtempSync(join(tmpdir(), "factory-token-state-"));
const stateDir = join(repo, ".jaiph", "factory", "state");
const git = (...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd: repo, encoding: "utf8" }).trim();
// Only this test's settings: a suite run inside a factory inherits its variables.
const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("FACTORY_")));

before(() => {
  git("init", "--quiet", "--initial-branch", "main");
  execFileSync(process.execPath, [join(home, "bin", "factory"), "init", "--workspace", repo, "--check", "true"], { env: clean, encoding: "utf8" });
  installStubFlows(repo);
  git("add", "-A");
  git("commit", "--quiet", "-m", "init");
});
after(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

// Starts a factory and returns it with what it logged, and a fetch for its API.
async function boot(env) {
  const lines = [];
  const original = console.error;
  console.error = (...parts) => lines.push(parts.join(" "));
  let app;
  try {
    app = await start({ ...clean, ...settings, FACTORY_WORKSPACE: repo, ...env });
  } finally {
    console.error = original;
  }
  const url = `http://127.0.0.1:${app.config.port}`;
  const call = async (path, { body, token } = {}) => {
    const response = await fetch(`${url}/api${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, text: await response.text() };
  };
  return { app, lines, url, call };
}

// Every API answer a signed-in UI reads: none may hold the token.
async function payloads(call, token) {
  const answers = [];
  for (const path of ["/status", "/activity", "/issues", "/schedules", "/progress", "/factories", "/clone"]) answers.push(await call(path, { token }));
  answers.push(await call("/settings", { body: {}, token }));
  for (const answer of answers) assert.equal(answer.status, 200, answer.text);
  return answers.map((answer) => answer.text).join("\n");
}

test("init stores the token in the state directory, owner-only, and nowhere in the repository", () => {
  const token = readFileSync(join(stateDir, "token"), "utf8").trim();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(statSync(join(stateDir, "token")).mode & 0o777, 0o600);
  const config = readFileSync(join(repo, ".jaiph", "factory", "factory.json"), "utf8");
  assert.ok(!config.includes(token));
  // Schedules may list env names such as GITHUB_TOKEN; what must never be in
  // factory.json is a token setting or its value.
  assert.doesNotMatch(config, /"(factory_)?token"\s*:/i);
  assert.equal(git("status", "--porcelain"), "", "the state directory is ignored");
  for (const file of git("ls-files").split("\n")) assert.ok(!readFileSync(join(repo, file), "utf8").includes(token), `${file} holds the token`);
});

test("start requires the stored token and prints its login link once", async () => {
  const token = readFileSync(join(stateDir, "token"), "utf8").trim();
  const first = await boot({ FACTORY_TOKEN: "", FACTORY_STATE: stateDir });
  try {
    assert.equal((await first.call("/status")).status, 401);
    assert.equal((await fetch(`${first.url}/`)).status, 200, "the UI shell loads so it can ask for the token");
    const link = first.lines.filter((line) => line.includes(token));
    assert.equal(link.length, 1, first.lines.join("\n"));
    assert.ok(link[0].includes(`${first.url}/#token=${token}`), "the token is in the fragment, not the query");
    const status = JSON.parse((await first.call("/status", { token })).text);
    assert.equal(status.auth_mode, "stored");
    assert.ok(!(await payloads(first.call, token)).includes(token));
  } finally {
    await first.app.stop();
  }
  const again = await boot({ FACTORY_TOKEN: "", FACTORY_STATE: stateDir });
  try {
    assert.ok(!again.lines.some((line) => line.includes(token)), "a later start does not log it");
    assert.ok(again.lines.some((line) => /token required; it is in .*state\/token/.test(line)));
    assert.equal((await again.call("/status")).status, 401);
  } finally {
    await again.app.stop();
  }
});

test("FACTORY_TOKEN wins over the stored token, and is never logged", async () => {
  const stored = readFileSync(join(stateDir, "token"), "utf8").trim();
  const factory = await boot({ FACTORY_TOKEN: "explicit-secret", FACTORY_STATE: stateDir });
  try {
    assert.equal((await factory.call("/status", { token: stored })).status, 401);
    assert.equal((await factory.call("/status", { token: "explicit-secret" })).status, 200);
    assert.ok(!factory.lines.some((line) => line.includes("explicit-secret") || line.includes(stored)));
  } finally {
    await factory.app.stop();
  }
});

test("FACTORY_TOKEN=off runs without a token, with a warning and the banner's mode", async () => {
  const factory = await boot({ FACTORY_TOKEN: "off", FACTORY_STATE: join(scratch, "off") });
  try {
    assert.ok(factory.lines.some((line) => /warning: FACTORY_TOKEN=off/.test(line)));
    const status = JSON.parse((await factory.call("/status")).text);
    assert.equal(status.auth_mode, "off");
    assert.equal((await factory.call("/token", { body: {} })).status, 409, "Set a token does not override the opt-out");
  } finally {
    await factory.app.stop();
  }
});

test("an install with no token keeps working, warns, and Set a token guards it", async () => {
  const state = join(scratch, "legacy");
  const factory = await boot({ FACTORY_TOKEN: "", FACTORY_STATE: state });
  try {
    assert.ok(factory.lines.some((line) => /warning: no token guards the UI and API/.test(line)));
    assert.equal(JSON.parse((await factory.call("/status")).text).auth_mode, "none");

    const logged = factory.lines.length;
    const original = console.error;
    console.error = (...parts) => factory.lines.push(parts.join(" "));
    let set;
    try {
      set = await factory.call("/token", { body: {} });
    } finally {
      console.error = original;
    }
    assert.equal(set.status, 200, set.text);
    const file = join(state, "token");
    assert.deepEqual(JSON.parse(set.text), { file });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const token = readFileSync(file, "utf8").trim();
    assert.ok(!set.text.includes(token));
    assert.equal(factory.lines.slice(logged).filter((line) => line.includes(`#token=${token}`)).length, 1, "its login link is printed");

    assert.equal((await factory.call("/status")).status, 401, "the next request needs it");
    assert.equal((await factory.call("/token", { body: {} })).status, 401);
    const status = JSON.parse((await factory.call("/status", { token })).text);
    assert.equal(status.auth_mode, "stored");
    assert.ok(!(await payloads(factory.call, token)).includes(token));
    assert.equal((await factory.call("/token", { body: {}, token })).status, 409, "a second Set a token changes nothing");
    assert.deepEqual(readdirSync(state).filter((name) => name.startsWith("token")).sort(), ["token", "token-shown"]);
  } finally {
    await factory.app.stop();
  }
});
