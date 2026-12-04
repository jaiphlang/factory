// Related repositories edited from the Resources page: added, changed and
// removed through the settings path, saved to factory.json, and checked out
// without a restart. Entries the page did not touch stay as written.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { api, app, cloneGit, inClone, related, saveSettings, useFactory, waitFor } from "./harness.mjs";

useFactory();

const other = mkdtempSync(join(tmpdir(), "factory-other-"));
const otherGit = (...argv) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd: other, encoding: "utf8" }).trim();
otherGit("init", "--quiet", "--initial-branch", "main");
writeFileSync(join(other, "README.md"), "main\n");
otherGit("add", "-A");
otherGit("commit", "--quiet", "-m", "main");
otherGit("checkout", "--quiet", "-b", "side");
writeFileSync(join(other, "README.md"), "side\n");
otherGit("commit", "--quiet", "-am", "side");
otherGit("checkout", "--quiet", "main");
after(() => rmSync(other, { recursive: true, force: true }));

const fileContext = () => JSON.parse(readFileSync(inClone(".jaiph/factory/factory.json"), "utf8")).context;
const listed = async (name) => (await api("/api/status")).json.context.find((entry) => entry.name === name);
const LIB = { name: "lib", path: related };

test("a related repository is added, edited and removed, saved to factory.json, without a restart", async () => {
  assert.deepEqual(fileContext(), [LIB]);
  assert.deepEqual(await listed("lib").then(({ path, url, branch_saved: branch }) => ({ path, url, branch })), { path: related, url: undefined, branch: "" });

  assert.equal((await saveSettings({ add_context: { name: "other", path: other, branch: "" } })).status, 200);
  assert.deepEqual(fileContext(), [LIB, { name: "other", path: other }]);
  assert.match(cloneGit("log", "-1", "--format=%s"), /Change settings: context/);
  const added = await waitFor("the new checkout", async () => (await listed("other"))?.commit ? await listed("other") : null);
  assert.equal(added.branch, "main");
  assert.equal(readFileSync(join(app.config.contextDir, "other", "README.md"), "utf8"), "main\n");
  assert.match(readFileSync(join(app.config.handoffDir, "context.md"), "utf8"), /^- other: /m);

  assert.equal((await saveSettings({ edit_context: { name: "other", entry: { name: "other", path: other, branch: "side" } } })).status, 200);
  assert.deepEqual(fileContext(), [LIB, { name: "other", path: other, branch: "side" }]);
  await waitFor("the branch switch", async () => (await listed("other"))?.branch === "side");
  assert.equal(readFileSync(join(app.config.contextDir, "other", "README.md"), "utf8"), "side\n");

  assert.equal((await saveSettings({ remove_context: "other" })).status, 200);
  assert.deepEqual(fileContext(), [LIB], "the entry the page did not touch is as written");
  assert.equal(await listed("other"), undefined);
  await waitFor("the checkout to go", async () => !existsSync(join(app.config.contextDir, "other")));
});

test("credentials, duplicates and unknown names are refused and leave the file alone", async () => {
  const refusals = [
    [{ add_context: { name: "creds", url: "https://user:secret@example.test/a.git" } }, /carries credentials/],
    [{ add_context: { name: "token", url: "https://ghp_abc@example.test/a.git" } }, /carries credentials/],
    [{ add_context: { name: "lib", path: other } }, /context names must be unique/],
    [{ add_context: { name: "Bad Name", path: other } }, /context name must be/],
    [{ edit_context: { name: "missing", entry: { name: "missing", path: other } } }, /no related repository named "missing"/],
    [{ remove_context: "missing" }, /no related repository named "missing"/],
  ];
  for (const [body, error] of refusals) {
    const refused = await saveSettings(body);
    assert.equal(refused.status, 409, JSON.stringify(body));
    assert.match(refused.json.error, error);
  }
  assert.deepEqual(fileContext(), [LIB]);
});
