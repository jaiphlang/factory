import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { Store } from "../ledger/index.mjs";
import { reportMessage, reportOutcomes, settleImport } from "./imports.mjs";

const dir = mkdtempSync(join(tmpdir(), "factory-imports-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const schedule = (id, args) => ({ id, title: id, cron: "*/15 * * * *", def: "import_github_issues", args, enabled: false });
const dispatched = [];
const factory = {
  store: new Store(dir),
  config: {
    schedules: [
      schedule("loud", { project: "o/r", label: "", trusted_authors: "maintainer, other", write_back: "yes" }),
      schedule("quiet", { project: "o/r", label: "", trusted_authors: "", write_back: "no" }),
    ],
  },
  defParams: { import_github_issues: ["project", "label", "trusted_authors", "write_back"], comment_github_issue: ["project", "number", "message"] },
  baseBranch: "main",
  log() {},
  parseResult: (run) => JSON.parse(run.result_text),
  reportMessage: (issue) => `ended ${issue.state}`,
  needsDef: (def) => def in factory.defParams,
  dispatch: async (def, args, link) => dispatched.push({ def, args, link }),
};

const run = (items) => ({ result_text: JSON.stringify({ source: "github", project: "o/r", items }) });
const imported = (number) => factory.store.findIssue((issue) => issue.external?.id === number);

test("trust comes from the schedule's trusted_authors, never from the run's result", () => {
  settleImport(factory, { schedule: "loud", def: "import_github_issues", run_id: "r1" }, run([
    { id: "1", title: "By a stranger who claims trust", author: "stranger", trusted: true },
    { id: "2", title: "By a maintainer", author: "maintainer", trusted: false },
  ]), "succeeded", "");
  assert.equal(imported("1").external.trusted, false);
  assert.equal(imported("2").external.trusted, true);
  assert.equal(imported("1").external.schedule, "loud");
  assert.equal(factory.store.state.schedules.loud.last.summary, "2 issue(s), 2 new");
  settleImport(factory, { schedule: "quiet", def: "import_github_issues", run_id: "r2" }, run([{ id: "3", author: "maintainer" }]), "succeeded", "");
  assert.equal(imported("3").external.trusted, false, "with no trusted_authors nobody is trusted");
});

test("an issue ending is commented back once per end state, only with write_back yes", async () => {
  const end = (issue, state) => { issue.state = state; factory.store.saveIssue(issue); return factory.store.getIssue(issue.id); };
  const loud = end(imported("1"), "rejected");
  const quiet = end(imported("3"), "rejected");
  const older = factory.store.createIssue({ title: "From a connector", external: { connector: "issues", type: "github", project: "o/r", id: "4", author: "x", trusted: false, reported: "" } });
  const legacy = end(older, "rejected");
  await reportOutcomes(factory, [loud, quiet, legacy]);
  await reportOutcomes(factory, [loud, quiet, legacy]);
  assert.deepEqual(dispatched, [{ def: "comment_github_issue", args: { project: "o/r", number: "1", message: "ended rejected" }, link: { report_for: loud.id, by: "factory" } }]);
  assert.equal(quiet.external.reported, "rejected", "a quiet end is still recorded, so it is never sent later");
});

test("a missing comment def skips the write-back, and it is sent once the def exists", async () => {
  const served = factory.defParams;
  factory.defParams = { import_github_issues: served.import_github_issues };
  const issue = factory.store.createIssue({ title: "Tracked", external: { connector: "issues", type: "github", project: "o/r", id: "9", schedule: "loud", author: "x", trusted: true, reported: "" } });
  issue.state = "rejected";
  factory.store.saveIssue(issue);
  const before = dispatched.length;
  await reportOutcomes(factory, [issue]);
  assert.equal(dispatched.length, before);
  assert.equal(issue.external.reported, "");
  factory.defParams = served;
  await reportOutcomes(factory, [issue]);
  assert.equal(dispatched.length, before + 1);
});

test("reportMessage posts agent text only for trusted authors, and clips it", () => {
  const canary = "CANARY-SECRET";
  const make = (external, state, extra = {}) => ({ state, thread: [{ kind: "declined", text: canary }], commit: "a".repeat(40), ...extra, external });
  const f = { baseBranch: "main" };
  const review = { summary: canary };
  assert.doesNotMatch(reportMessage(f, make({ trusted: false }, "declined")), /CANARY/);
  assert.match(reportMessage(f, make({ trusted: false }, "declined")), /^Jaiph Factory is not working on this issue\.$/);
  assert.doesNotMatch(reportMessage(f, make({ trusted: false }, "done", { review })), /CANARY/);
  assert.match(reportMessage(f, make({ trusted: true }, "done", { review })), /CANARY/);
  assert.match(reportMessage(f, make({ trusted: true }, "rejected")), /CANARY/);
  for (const external of [{}, undefined, { trusted: "true" }]) {
    assert.doesNotMatch(reportMessage(f, make(external, "rejected")), /CANARY/);
  }
  const long = reportMessage(f, make({ trusted: true }, "rejected", { thread: [{ kind: "declined", text: "x".repeat(5000) }] }));
  assert.ok(long.length <= 1500);
});
