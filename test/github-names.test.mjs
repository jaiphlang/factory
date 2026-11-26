// What may go into a token-bearing GitHub API path: the control plane's
// rules (server/core/github.mjs) and the GitHub import flow's
// (github_path in flows/schedules/github_issues.jh) decide the same cases the same way.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { NUMBER_REFUSAL, PROJECT_REFUSAL, githubProject, isIssueNumber, repoPath } from "../server/core/github.mjs";

const owner39 = "a".repeat(39);
const repo100 = "r".repeat(100);
const ACCEPTED = ["acme/widgets", "a-b/c.d_e", "A1/x", `${owner39}/r`, `o/${repo100}`, "o/.github", "o/..x"];
const REFUSED = [
  "../x", "a/b/c", "a/..", "a/.", "/widgets", "acme/", "", "acme", "-acme/widgets", `${"a".repeat(40)}/r`, `o/${"r".repeat(101)}`,
  "ac_me/widgets", "ac.me/widgets", "acme/wid gets", "acme/wid%2fgets", "acme/widgets\n", "acme/wïdgets", "acme/widgets?x",
];
const NUMBERS = { "7": true, "42": true, "": false, "7a": false, "-1": false, "7/../x": false, "²": false, "7\n": false };

// The flow's github_path script, run as the flow runs it.
const flow = readFileSync(new URL("../flows/schedules/github_issues.jh", import.meta.url), "utf8");
const body = /^export script github_path = python3'''\n([\s\S]*?)\n'''/m.exec(flow)[1].replace(/^ {2}/gm, "");
function flowPath(project, number = "") {
  try {
    return { path: execFileSync("python3", ["-I", "-c", body, project, number], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (error) {
    return { refusal: error.stderr.trim() };
  }
}

test("an owner/repo is accepted by both rule sets, and its path is built from the encoded parts", () => {
  for (const project of ACCEPTED) {
    assert.deepEqual(githubProject(project), { owner: project.split("/")[0], repo: project.split("/")[1] }, project);
    assert.equal(repoPath(project), `/repos/${project}`, project);
    assert.deepEqual(flowPath(project), { path: `/repos/${project}` }, project);
  }
  assert.deepEqual(flowPath("a-b/c.d_e", "42"), { path: "/repos/a-b/c.d_e/issues/42" });
});

test("anything else is refused by both, with the same sentence", () => {
  for (const project of REFUSED) {
    assert.equal(githubProject(project), null, JSON.stringify(project));
    assert.throws(() => repoPath(project), { message: PROJECT_REFUSAL });
    assert.deepEqual(flowPath(project), { refusal: PROJECT_REFUSAL }, JSON.stringify(project));
  }
});

test("an issue number is digits only, in both", () => {
  for (const [number, valid] of Object.entries(NUMBERS)) {
    assert.equal(isIssueNumber(number), valid, JSON.stringify(number));
    if (number === "") continue;
    assert.deepEqual(flowPath("acme/widgets", number), valid ? { path: `/repos/acme/widgets/issues/${number}` } : { refusal: NUMBER_REFUSAL }, JSON.stringify(number));
  }
});
