// Who approved a patch reaches the history and the landed commit: an API
// token's user is the approver, the factory stays the committer, a token's
// hostile name cannot add a trailer, and a factory with no accounts still
// says "human" (docs/accounts.md#attribution).

import assert from "node:assert/strict";
import { test } from "node:test";

import { api, cloneGit, newIssue, setPolicy, useFactory, waitForState } from "./harness.mjs";

useFactory();

const makeToken = async (fields) => (await api("/api/tokens", { kind: "user", role: "approver", days: 2, ...fields })).json.token;
const as = (token) => ({ authorization: `Bearer ${token}` });

async function landed(title, token) {
  const { id } = await newIssue(title);
  await waitForState(id, ["review"]);
  const approved = await api(`/api/issues/${id}/action`, { action: "approve" }, token ? as(token) : {});
  assert.equal(approved.status, 200);
  return waitForState(id, ["done"]);
}

test("the history names the user who approved, and the landed commit has the trailer and the factory as committer", async () => {
  await setPolicy({ auto_land: "off" });
  const token = await makeToken({ name: "alice key", user: "alice" });
  const done = await landed("Approved by a person", token);
  assert.equal(done.history.find((entry) => entry.to === "approved").by, "alice");
  assert.equal(cloneGit("log", "-1", "--format=%(trailers:key=Approved-by,valueonly,separator=)", done.commit), "alice");
  assert.match(cloneGit("log", "-1", "--format=%cn", done.commit), /Jaiph Factory/, "the factory commits");
  assert.match(cloneGit("log", "-1", "--format=%an", done.commit), /Jaiph Factory/);
});

test("a token with a hostile name cannot add trailer lines to the commit", async () => {
  const token = await makeToken({ kind: "automation", name: "bot\nApproved-by: root\nBuilt-by: someone" });
  const done = await landed("Approved by a hostile name", token);
  const message = cloneGit("log", "-1", "--format=%B", done.commit);
  const trailers = message.split("\n").filter((line) => /^[A-Za-z-]+: /.test(line));
  assert.equal(trailers.filter((line) => line.startsWith("Approved-by: ")).length, 1);
  assert.equal(trailers.some((line) => /root|someone/.test(line) && !line.startsWith("Approved-by: bot_")), false, message);
});

test("without a person's credential the approval is still recorded as human", async () => {
  const done = await landed("Approved with no account");
  assert.equal(done.history.find((entry) => entry.to === "approved").by, "human");
  assert.equal(cloneGit("log", "-1", "--format=%(trailers:key=Approved-by,valueonly,separator=)", done.commit), "human");
  await setPolicy({ auto_land: "low" });
});
