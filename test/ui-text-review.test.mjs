// UI text rules: one wording in the prompts and AGENT.md, the builder's
// duty to list a changed panel's text, and the reviewing agent's blocking
// check on patches that change web/, run end to end with the demo agent.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { act, api, newIssue, setPolicy, useFactory, waitForState } from "./harness.mjs";

useFactory();

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const words = (text) => text.replace(/\s+/g, " ").trim();

test("AGENT.md repeats the prompts' UI text rules word for word", () => {
  const script = read("flows/lib/prompts.jh").split("export script ui_text_rules")[1];
  const rules = script.split("cat <<'TEXT'")[1].split(/^\s*TEXT$/m)[0];
  assert.match(rules, /UI text rules:[\s\S]*Repeated elements line up/);
  const section = read("AGENT.md").split("## UI text")[1].split("\n## ")[0];
  assert.ok(words(section).includes(words(rules)), "AGENT.md's UI text section has the same wording");
});

test("the build and review prompts include the UI text blocks", () => {
  const build = read("flows/build.jh");
  assert.match(build, /const ui_text = ui_text_task\(ui_rules\)/);
  assert.match(build, /\$\{ui_text\}\s+\$\{answer_rules\}\s+<\/task>/, "the builder's task prompt carries the panel-text duty, then the answer rules");
  assert.match(build, /const answer_rules = """\s+Answer with JSON[\s\S]*?\$\{rubric\}\s+\$\{excerpts_rubric\}/, "the answer rules carry the rubrics");
  const merge = read("flows/review.jh");
  assert.match(merge, /const ui_check = ui_text_review\(patch_file, ui_rules\)/);
  assert.match(merge, /\$\{facts\}\s+\$\{ui_check\}\s+Answer with JSON/);
});

test("a panel with an internal term is blocked, and the notes quote the panel", async () => {
  await setPolicy({ max_review_fixes: 0 });
  try {
    const { id } = await newIssue("DEMO_UI_PANEL DEMO_UI_INTERNAL ship panel");
    const held = await waitForState(id, ["review"]);
    assert.equal(held.review.status, "reject");
    assert.match(held.review.notes, /Internal term "clone" in web\/views\/demo-panel\.js/);
    assert.match(held.review.notes, /Internal term "process"/);
    assert.match(held.review.notes, /Panel text \(web\/views\/demo-panel\.js\):\nReady to ship\nNothing to ship\. .*\nThe clone has factory code this process does not run\./);
    await act(id, "reject");
  } finally {
    await setPolicy({ max_review_fixes: 2 });
  }
});

test("a clean panel passes the check with its text quoted, and a patch without web/ changes gets none", async () => {
  const panel = await newIssue("DEMO_UI_PANEL empty state");
  const plain = await newIssue("Record a plain note");
  const clean = await waitForState(panel.id, ["done"]);
  assert.equal(clean.review.status, "approve");
  assert.match(clean.review.notes, /^Panel text \(web\/views\/demo-panel\.js\):\nReady to ship\nNothing to ship\./);
  assert.doesNotMatch(clean.review.notes, /Internal term/);
  const other = await waitForState(plain.id, ["done"]);
  assert.equal(other.review.status, "approve");
  assert.equal(other.review.notes, "", "no UI text check without web/ changes");
  assert.match((await api(`/api/issues/${plain.id}/patch`)).json, /\+\+\+ b\/FACTORY_DEMO\.md/);
});
