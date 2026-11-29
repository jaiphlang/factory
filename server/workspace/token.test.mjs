// The UI token: stored owner-only, which source wins, the off switch, and
// the login link printed once.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { loadConfig } from "./config.mjs";
import { announceToken, createToken, readToken, resolveToken, tokenFile } from "./token.mjs";

const dirs = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-token-"));
  dirs.push(dir);
  return dir;
};
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

test("a stored token is random, owner-only, kept unless replaced", () => {
  const state = join(scratch(), "state");
  const token = createToken(state);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(statSync(tokenFile(state)).mode & 0o777, 0o600);
  assert.equal(readToken(state), token);
  assert.equal(createToken(state), token, "a second init keeps it");
  const replaced = createToken(state, { replace: true });
  assert.notEqual(replaced, token);
  assert.equal(readToken(state), replaced);
  assert.equal(statSync(tokenFile(state)).mode & 0o777, 0o600);
});

test("FACTORY_TOKEN wins over the stored token; off and none run without one", () => {
  const state = scratch();
  assert.deepEqual(resolveToken({}, state), { token: "", source: "none" });
  assert.deepEqual(resolveToken({ FACTORY_TOKEN: "" }, state), { token: "", source: "none" }, "empty counts as unset");
  const stored = createToken(state);
  assert.deepEqual(resolveToken({}, state), { token: stored, source: "stored" });
  assert.deepEqual(resolveToken({ FACTORY_TOKEN: "mine" }, state), { token: "mine", source: "env" });
  assert.deepEqual(resolveToken({ FACTORY_TOKEN: "off" }, state), { token: "", source: "off" });
});

test("off is refused off loopback; a stored token is enough there", () => {
  const workspace = scratch();
  const state = join(workspace, "state");
  const env = { FACTORY_WORKSPACE: workspace, FACTORY_STATE: state, FACTORY_HOST: "0.0.0.0" };
  assert.throws(() => loadConfig({ ...env, FACTORY_TOKEN: "off" }), /FACTORY_TOKEN=off is allowed only on loopback/);
  assert.throws(() => loadConfig(env), /FACTORY_TOKEN is required when FACTORY_HOST is not loopback/);
  const token = createToken(state);
  const config = loadConfig(env);
  assert.equal(config.token, token);
  assert.equal(config.tokenSource, "stored");
  assert.equal(loadConfig({ ...env, FACTORY_HOST: "127.0.0.1", FACTORY_TOKEN: "off" }).tokenSource, "off");
});

test("the login link is printed once per stored token, in the fragment; later starts name the file", () => {
  const state = scratch();
  const token = createToken(state);
  const config = { stateDir: state, token, tokenSource: "stored" };
  const lines = [];
  const log = (line) => lines.push(line);
  announceToken(config, "http://127.0.0.1:7433", log);
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes(`http://127.0.0.1:7433/#token=${token}`), lines[0]);
  announceToken(config, "http://127.0.0.1:7433", log);
  assert.equal(lines.length, 2);
  assert.ok(!lines[1].includes(token));
  assert.match(lines[1], /token required; it is in .*token\)/);

  config.token = createToken(state, { replace: true });
  announceToken(config, "http://127.0.0.1:7433", log);
  assert.ok(lines[2].includes(`#token=${config.token}`), "a new token is announced once more");
});

test("FACTORY_TOKEN is never logged; off and none warn on every start", () => {
  const state = scratch();
  const lines = [];
  const log = (line) => lines.push(line);
  announceToken({ stateDir: state, token: "env-secret", tokenSource: "env" }, "http://x", log);
  assert.deepEqual(lines, ["open http://x (token required: FACTORY_TOKEN)"]);
  lines.length = 0;
  announceToken({ stateDir: state, token: "", tokenSource: "off" }, "http://x", log);
  assert.match(lines[1], /^warning: FACTORY_TOKEN=off/);
  lines.length = 0;
  announceToken({ stateDir: state, token: "", tokenSource: "none" }, "http://x", log);
  assert.match(lines[1], /^warning: no token guards the UI and API/);
});

test("an empty token file counts as no token", () => {
  const state = scratch();
  writeFileSync(tokenFile(state), "\n");
  assert.equal(resolveToken({}, state).source, "none");
});

test("sameToken compares in constant time and never matches an empty token", async () => {
  const { sameToken } = await import("./token.mjs");
  assert.equal(sameToken("abc", "abc"), true);
  assert.equal(sameToken("abd", "abc"), false);
  assert.equal(sameToken("ab", "abc"), false);
  assert.equal(sameToken("", ""), false);
  assert.equal(sameToken(undefined, "abc"), false);
});
