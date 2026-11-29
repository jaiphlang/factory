import assert from "node:assert/strict";
import { test } from "node:test";

import { actorOf, approverName, cleanName, isPerson, nameActor } from "./actor.mjs";

test("the actor is the user, the token's user or name, or the token", () => {
  assert.equal(actorOf({ kind: "session", login: "alice" }, true), "alice");
  assert.equal(actorOf({ kind: "api", login: "bob", name: "bob key" }, true), "bob");
  assert.equal(actorOf({ kind: "api", login: "", name: "ci-bot" }, false), "ci-bot", "an API token counts without accounts");
  assert.equal(actorOf({ kind: "token", name: "token" }, true), "token");
  assert.equal(actorOf({ kind: "token", name: "token" }, false), "human", "a token-only factory is unchanged");
  assert.equal(actorOf({ kind: "open" }, false), "human");
  assert.equal(actorOf({ kind: "flows" }, false), "flows");
  assert.equal(actorOf(null, true), "human");
});

test("a login that is a step or a system name is recorded as user:<login>", () => {
  for (const name of ["build", "Triage", "factory", "agent", "doctor", "human", "token", "cron"]) assert.equal(nameActor(name), `user:${name}`);
  assert.equal(actorOf({ kind: "session", login: "review" }, true), "user:review");
  assert.equal(isPerson("user:review"), true);
  assert.equal(isPerson("review"), false);
  assert.equal(isPerson("alice") && isPerson("human") && isPerson("token"), true);
  assert.equal(isPerson("parent") || isPerson("agent") || isPerson(""), false);
});

test("names are one safe word", () => {
  assert.equal(cleanName("ci bot\nApproved-by: root"), "ci_bot_Approved-by_root");
  assert.equal(nameActor("\n\n"), "unknown");
  assert.equal(cleanName("x".repeat(200)).length, 64);
});

test("the Approved-by name drops the prefix, and is empty for the factory", () => {
  assert.equal(approverName("user:build"), "user:build", "a login equal to a reserved name keeps its prefix");
  assert.equal(approverName("user:human"), "user:human");
  assert.equal(approverName("alice"), "alice");
  assert.equal(approverName("human"), "human");
  assert.equal(approverName("parent"), "parent factory");
  assert.equal(approverName("agent"), "");
  assert.equal(approverName("alice\nApproved-by: root"), "alice_Approved-by_root", "a stored name cannot add a line");
});
