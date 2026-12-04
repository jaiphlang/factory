// The files the reviewing agent marks as key: sanitized when a review
// settles, shown first in the diff view, and never part of the merge decision.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

class FakeNode {}
class Text extends FakeNode {
  constructor(text) { super(); this.text = text; }
  get textContent() { return this.text; }
}
class Element extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.children = []; this.attrs = {}; this.className = ""; }
  get textContent() { return this.children.map((child) => child.textContent).join(""); }
  set textContent(text) { this.children = [new Text(text)]; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  addEventListener(name, fn) { (this.listeners ??= []).push([name, fn]); }
  all(test) { return this.children.flatMap((child) => (child instanceof Element ? [...(test(child) ? [child] : []), ...child.all(test)] : [])); }
}
globalThis.Node = FakeNode;
globalThis.document = { createElement: (tag) => new Element(tag), createTextNode: (text) => new Text(text) };

const { diffView } = await import("../web/lib/format.js");
const { checkCited } = await import("../server/core/key-changes.mjs");
const { mergeDecision } = await import("../server/factory/gates.mjs");
const { settleBuild } = await import("../server/factory/settle.mjs");
const { reviewHighlights, settleReview } = await import("../server/factory/settle-review.mjs");
const { landOrReview } = await import("../server/factory/gates.mjs");
const { takeKeyChanges } = await import("../server/core/key-changes.mjs");
const { stageCall } = await import("../server/factory/stages.mjs");
const { scoreReview, sendBack } = await import("../server/factory/verdicts.mjs");
// The topics the check and the review call as methods of the factory.
const wire = (factory) => Object.assign(factory, {
  mergeDecision: (issue, seen) => mergeDecision(factory, issue, seen),
  scoreReview: (issue, result) => scoreReview(factory, issue, result),
  sendBack: (issue) => sendBack(factory, issue),
  landOrReview: (issue, facts) => landOrReview(factory, issue, facts),
});

const patch = (...paths) => paths.map((path) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`).join("");
const byClass = (name) => (node) => node.className === name;
const fileOrder = (node) => node.all(byClass("diff-file")).map((file) => file.children[0].textContent);
const headings = (node) => node.all((child) => child.tag === "h2").map((child) => child.textContent);

test("highlighted files go under Key changes with their notes, and every file is under All changes", () => {
  const view = diffView(patch("a.js", "b.js", "c.js", "d.js"), {
    highlights: [{ path: "c.js", note: "the new rule" }, { path: "gone.js", note: "not in the patch" }, { path: "a.js", note: "its caller" }],
  });
  assert.deepEqual(headings(view), ["Key changes", "All changes"]);
  assert.doesNotMatch(view.textContent, /Other changes/);
  const [key] = view.all(byClass("diff-group"));
  assert.deepEqual(fileOrder(key), ["c.js", "a.js"]);
  assert.deepEqual(fileOrder(view.all(byClass("diff-all"))[0]), ["a.js", "b.js", "c.js", "d.js"]);
  assert.deepEqual(key.all(byClass("diff-desc")).map((note) => note.textContent), ["the new rule", "its caller"]);
  assert.equal(view.all(byClass("diff-note")).length, 0);
  const [item] = key.all(byClass("diff-item"));
  assert.equal(item.all(byClass("diff-file"))[0].all(byClass("diff-desc")).length, 0);
  assert.doesNotMatch(view.textContent, /not in the patch/);
});

test("without highlights, or with none that match, the diff renders as before", () => {
  for (const highlights of [undefined, [], [{ path: "gone.js", note: "x" }], "nonsense", [null, { note: "no path" }]]) {
    const view = diffView(patch("a.js", "b.js"), { highlights });
    assert.deepEqual(headings(view), ["All changes"]);
    assert.equal(view.all(byClass("diff-group")).length, 0);
    assert.deepEqual(fileOrder(view), ["a.js", "b.js"]);
  }
});

test("when every file is highlighted, All changes still lists them", () => {
  const view = diffView(patch("a.js"), { highlights: [{ path: "a.js", note: "" }] });
  assert.deepEqual(headings(view), ["Key changes", "All changes"]);
  assert.equal(view.all(byClass("diff-desc")).length, 0);
});

test("a highlighted file has its own rows in Key changes, so All changes keeps its rows", () => {
  const view = diffView(patch("a.js"), { highlights: [{ path: "a.js", note: "n" }] });
  const rowsOf = (node) => node.all((child) => child.tag === "div" && /\b(add|del)\b/.test(child.className));
  const [key] = view.all(byClass("diff-group"));
  const [all] = view.all(byClass("diff-all"));
  const inKey = rowsOf(key);
  const inAll = rowsOf(all);
  assert.ok(inKey.length > 0 && inAll.length > 0);
  assert.ok(inKey.every((row) => !inAll.includes(row)));
});

test("review highlights are sanitized: only patch paths, no duplicates, at most 5", () => {
  const paths = ["a.js", "b.js", "c.js", "d.js", "e.js", "f.js", "g.js"];
  const raw = JSON.stringify([
    { path: "a.js", note: "first" }, { path: "a.js", note: "again" }, { path: "x.js", note: "elsewhere" },
    { path: 3, note: "bad" }, { path: "b.js", note: 7 }, null, "c.js", { path: "b.js" },
    { path: "c.js", note: "line\nbreak" }, { path: "d.js", note: "z".repeat(500) }, { path: "e.js", note: "e" }, { path: "f.js", note: "f" },
  ]);
  const out = reviewHighlights(raw, paths);
  assert.deepEqual(out.map((item) => item.path), ["a.js", "b.js", "c.js", "d.js", "e.js"]);
  assert.deepEqual([out[0].note, out[1].note, out[2].note], ["first", "", "line break"]);
  assert.equal(out[3].note.length, 300);
  for (const bad of [undefined, "", "not json", "{}", JSON.stringify({ path: "a.js" }), 42]) assert.deepEqual(reviewHighlights(bad, paths), []);
  assert.deepEqual(reviewHighlights([{ path: "a.js", note: "array" }], paths), [{ path: "a.js", note: "array" }]);
});

test("settling a review stores the highlights and leaves the merge decision alone", async () => {
  // The check no longer stores a review. This is the agent review of a patch
  // whose check already passed, which is what feeds the gates.
  const settle = async (highlights) => {
    const moves = [];
    const factory = {
      policy: { risk_threshold: 3, auto_land: "low", auto_land_max_lines: 200, sensitive_paths: [], max_review_fixes: 2 },
      refusesPaths: () => false,
      store: { transition: (_issue, state) => moves.push(state) },
    };
    wire(factory);
    const issue = {
      id: "I-1", type: "change", risk: 2, approved_patch_id: "",
      patch: { stage: "merged", check: "passed", id: "p1", change_id: "c1", paths: ["a.js", "b.js"], insertions: 2, deletions: 2 },
    };
    await settleReview(factory, issue, { status: "approve", reason: "  Small and checked.  ", summary: "s", notes: "", highlights }, { run_id: "r1" });
    return { issue, moves };
  };
  const plain = await settle(undefined);
  const marked = await settle(JSON.stringify([{ path: "b.js", note: "why" }, { path: "nope.js", note: "no" }]));
  assert.equal(plain.issue.review.reason, "Small and checked.");
  assert.deepEqual(plain.issue.review.highlights, []);
  assert.deepEqual(marked.issue.review.highlights, [{ path: "b.js", note: "why" }]);
  assert.deepEqual(marked.issue.merge, plain.issue.merge);
  assert.deepEqual(marked.moves, plain.moves);
  assert.equal(marked.issue.merge.auto, true);
});

test("a review result without a reason stores an empty reason", async () => {
  const factory = {
    policy: { risk_threshold: 3, auto_land: "off", auto_land_max_lines: 200, sensitive_paths: [], max_review_fixes: 2 },
    store: { transition() {} },
  };
  wire(factory);
  const issue = {
    id: "I-1", type: "change", risk: 2, approved_patch_id: "",
    patch: { stage: "merged", check: "passed", paths: ["a.js"], insertions: 1, deletions: 1 },
  };
  await settleReview(factory, issue, { status: "unsure", summary: "s", notes: "" }, { run_id: "r1" });
  assert.equal(issue.review.reason, "");
});

const longPatch = (path, hunks) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n` + hunks.map(({ at, context, changes }) =>
  `@@ -${at},${context + changes} +${at},${context + changes} @@\n${Array.from({ length: context }, (_, i) => ` c${i}\n`).join("")}${Array.from({ length: changes }, (_, i) => `+n${i}\n`).join("")}`).join("");
const keyGroup = (view) => view.all(byClass("diff-group"))[0] ?? view;
const diffRows = (view) => view.all((node) => ["add", "del", "hunk", ""].includes(node.className) && node.tag === "div" && node.children.length > 0 && node.className !== "diff-body" && node.className !== "diff-file");
const buttons = (view, label) => view.all((node) => node.tag === "button" && node.textContent === label);

test("a long key-change diff shows the busiest hunk, capped, with a count and expand button", () => {
  const text = longPatch("a.js", [{ at: 1, context: 3, changes: 2 }, { at: 50, context: 10, changes: 30 }]);
  const view = diffView(text, { highlights: [{ path: "a.js", note: "n" }] });
  const rows = diffRows(keyGroup(view));
  assert.equal(rows.length, 20);
  assert.match(rows[0].textContent, /^@@ -50,/);
  assert.match(view.textContent, /Showing 20 of 48 diff lines/);
  const [button] = buttons(view, "Show whole diff");
  assert.ok(button);
  button.onclick?.({ preventDefault() {} });
});

test("a short key-change diff, and files outside Key changes, show whole with no button", () => {
  const short = diffView(longPatch("a.js", [{ at: 1, context: 3, changes: 10 }]), { highlights: [{ path: "a.js", note: "n" }] });
  assert.equal(diffRows(keyGroup(short)).length, 15);
  assert.equal(buttons(short, "Show whole diff").length, 0);
  const plain = diffView(longPatch("a.js", [{ at: 1, context: 5, changes: 40 }]));
  assert.equal(diffRows(plain).length, 47);
  assert.equal(buttons(plain, "Show whole diff").length, 0);
});

const linesOf = (name) => `${Array.from({ length: 9 }, (_, i) => ` ${name}-${i === 0 ? "HEAD" : `L${i + 1}`}`).join("\n")}\n-${name}-old\n+${name}-CORE\n${Array.from({ length: 9 }, (_, i) => ` ${name}-L${i + 11}`).join("\n")}`;
const middle = (path) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,19 +1,19 @@\n${linesOf(path)}\n`;
const twoFiles = `${middle("a.js")}${middle("b.js")}`;
const fileRows = (view) => view.all(byClass("diff-file")).flatMap((file) => diffRows(file));

test("cited excerpts from the middle of two files render above the full diff and link to that place", () => {
  const checked = checkCited([
    { path: "b.js", start: 10, end: 10, note: "the core of b" },
    { path: "a.js", start: 10, end: 10, note: "the core of a" },
    { path: "a.js", start: 100, end: 110, note: "outside" },
  ], twoFiles);
  const view = diffView(twoFiles, { keyChanges: checked, highlights: [{ path: "a.js", note: "FILEMARK" }] });
  const plain = diffView(twoFiles);
  assert.deepEqual(headings(view), ["Key changes", "All changes"]);
  assert.doesNotMatch(view.textContent, /Other changes|FILEMARK|cited range|left out/);
  const excerpts = view.all(byClass("diff-excerpt"));
  assert.equal(excerpts.length, 2);
  assert.deepEqual(excerpts.map((node) => node.all((child) => child.tag === "a")[0].textContent), ["b.js", "a.js"]);
  assert.deepEqual(excerpts.map((node) => node.all((child) => child.tag === "a")[0].attrs.href), ["#kc-0", "#kc-1"]);
  for (const excerpt of excerpts) {
    assert.match(excerpt.textContent, /CORE/);
    assert.doesNotMatch(excerpt.textContent, /HEAD/);
  }
  assert.deepEqual(fileOrder(view.all(byClass("diff-all"))[0]), ["a.js", "b.js"]);
  assert.equal(fileRows(view).length, fileRows(plain).length);
  assert.match(fileRows(view).map((row) => row.textContent).join("\n"), /a.js-HEAD/);
  const anchor = view.all((node) => node.attrs?.id === "kc-0");
  assert.equal(anchor.length, 1);
  assert.match(anchor[0].textContent, /b.js-old/);
  const inFull = view.all(byClass("diff-file")).some((file) => file.all((node) => node.attrs?.id === "kc-0").length > 0);
  const inExcerpt = view.all(byClass("diff-excerpt")).some((node) => node.all((child) => child.attrs?.id === "kc-0").length > 0);
  assert.equal(inFull, true);
  assert.equal(inExcerpt, false);
  const link = excerpts[0].all((child) => child.tag === "a")[0];
  const event = { preventDefault() { this.prevented = true; }, prevented: false };
  const scrolled = [];
  document.getElementById = (id) => ({ scrollIntoView: (opts) => scrolled.push([id, opts]) });
  link.listeners.find(([name]) => name === "click")[1](event);
  assert.equal(event.prevented, true);
  assert.deepEqual(scrolled, [["kc-0", { block: "center" }]]);
});

test("a range outside the hunks is left out silently, not shown from the top of the file", () => {
  const checked = checkCited([{ path: "a.js", start: 100, end: 110, note: "NOTSHOWN" }], twoFiles);
  const view = diffView(twoFiles, { keyChanges: checked });
  assert.deepEqual(headings(view), ["All changes"]);
  assert.equal(view.all(byClass("diff-excerpt")).length, 0);
  assert.doesNotMatch(view.textContent, /cited range|left out|NOTSHOWN/);
  assert.deepEqual(fileOrder(view), ["a.js", "b.js"]);
});

test("a patch with no key_changes shows the full diff only", () => {
  const view = diffView(twoFiles, { keyChanges: null, highlights: [] });
  assert.deepEqual(headings(view), ["All changes"]);
  assert.equal(view.all(byClass("diff-group")).length, 0);
  assert.equal(view.all(byClass("diff-excerpt")).length, 0);
  assert.deepEqual(fileOrder(view), ["a.js", "b.js"]);
});

test("an empty cited list is present, so older file marks stay unused", () => {
  const view = diffView(twoFiles, { keyChanges: { kept: [], dropped: 0, cited: [] }, highlights: [{ path: "b.js", note: "FILEMARK" }] });
  assert.deepEqual(headings(view), ["All changes"]);
  assert.doesNotMatch(view.textContent, /FILEMARK|Key changes/);
  assert.deepEqual(fileOrder(view), ["a.js", "b.js"]);
});

const cited = (view) => view.all(byClass("diff-excerpt"));
const oneCited = () => diffView(twoFiles, { keyChanges: checkCited([{ path: "a.js", start: 10, end: 10, note: "the core of a" }], twoFiles) });

test("the description sits above the code box, and the box header is the file name link", () => {
  const view = oneCited();
  const [item] = view.all(byClass("diff-item"));
  assert.equal(item.children[0].textContent, "the core of a:");
  assert.equal(item.children[1].className, "diff-excerpt");
  assert.doesNotMatch(cited(view)[0].textContent, /the core of a/);
  const header = cited(view)[0].children[0];
  assert.equal(header.tag, "a");
  assert.equal(header.textContent, "a.js");
  assert.equal(header.attrs.href, "#kc-0");
});

test("the box shows line numbers, blank on the new side for a deleted line", () => {
  const rows = cited(oneCited())[0].all((node) => node.tag === "div" && node.className.includes("full"));
  const numbers = rows.map((row) => row.children[0].textContent);
  assert.ok(rows.length > 2);
  assert.equal(rows.find((row) => row.className.includes("del")).children[0].textContent, "");
  assert.equal(rows.find((row) => row.className.includes("add")).children[0].textContent, "10");
  assert.ok(numbers.includes("9"));
});

test("every box row with a new-side line has its number; only deleted lines are blank", () => {
  const rows = cited(oneCited())[0].all((node) => node.tag === "div" && node.className.includes("full"));
  for (const row of rows) {
    if (row.className.includes("del")) assert.equal(row.children[0].textContent, "");
    else assert.match(row.children[0].textContent, /^\d+$/);
  }
});

test("All changes is open for a small patch and collapsed when the line limit applies; Key changes stays visible", () => {
  const small = oneCited();
  assert.equal(small.all(byClass("diff-all"))[0].attrs.open, "");
  assert.doesNotMatch(small.textContent, /Showing the first/);
  const big = `${twoFiles}${"diff --git a/z.js b/z.js\n@@ -1 +1 @@\n"}${"+x\n".repeat(6100)}`;
  const view = diffView(big, { keyChanges: checkCited([{ path: "a.js", start: 10, end: 10, note: "n" }], big) });
  assert.equal(view.all(byClass("diff-all"))[0].attrs.open, undefined);
  assert.match(view.textContent, /Showing the first 6000 of \d+ lines/);
  const group = view.all(byClass("diff-group"))[0];
  assert.equal(group.all(byClass("diff-all")).length, 0);
  assert.equal(group.all(byClass("diff-excerpt")).length, 1);
});

test("the file name link opens All changes before scrolling", () => {
  const view = oneCited();
  const link = cited(view)[0].children[0];
  document.getElementById = () => ({ scrollIntoView() {} });
  const all = view.all(byClass("diff-all"))[0];
  all.open = false;
  link.listeners.find(([name]) => name === "click")[1]({ preventDefault() {} });
  assert.equal(all.open, true);
});

test("building stores a checked list, reviewing can replace it, and a replay drops ranges without remapping", async () => {
  const text = middle("a.js");
  const later = "diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -40,3 +40,3 @@\n a\n-b\n+c\n";
  const factoryFor = (patchText) => wire({
    policy: { risk_threshold: 3, auto_merge: "low", auto_merge_max_lines: 200, sensitive_paths: [], max_review_fixes: 2, min_confidence: 7, min_quality: 7, rebuild_below_quality: 5 },
    takePatch: (issue) => { issue.patch = { check: "passed", paths: ["a.js"] }; return { id: "p1", paths: ["a.js"], lines: 2, insertions: 1, deletions: 1, change: "c1" }; },
    refusesPaths: () => false,
    askAfterBuild: () => false,
    scoreBuild() {},
    scoreReview() {},
    sendBack: () => false,
    store: { transition() {}, readPatch: () => patchText },
  });
  const built = { id: "I-1", type: "change", risk: 2, approved_patch_id: "" };
  const withList = { ...factoryFor(text), mergeDecision: (issue, seen) => mergeDecision({ policy: factoryFor(text).policy, refusesPaths: () => false }, issue, seen) };
  Object.assign(withList, { mergeDecision: (issue, seen) => mergeDecision(withList, issue, seen) });
  await settleBuild(factoryFor(text), built, { status: "built", check: "passed", key_changes: [{ path: "a.js", start: 10, end: 10, note: "the core" }, { path: "a.js", start: 80, end: 90, note: "no" }] }, { run_id: "r1" });
  assert.deepEqual(built.key_changes.kept, [{ path: "a.js", start: 10, end: 10, note: "the core" }]);
  assert.equal(built.key_changes.dropped, 1);
  const bare = { id: "I-2", type: "change", risk: 2, approved_patch_id: "" };
  await settleBuild(factoryFor(text), bare, { status: "built", check: "passed" }, { run_id: "r1" });
  assert.equal(bare.key_changes, null);

  const reviewed = { ...built, patch: { paths: ["a.js"], check: "passed" } };
  await settleReview(factoryFor(text), reviewed, { status: "approve", reason: "Fine.", summary: "s", notes: "", key_changes: [] }, { run_id: "r2" });
  assert.equal(reviewed.key_changes.cited[0].note, "the core", "[] keeps the builder's list");
  await settleReview(factoryFor(text), reviewed, { status: "approve", reason: "Fine.", summary: "s", notes: "Dropped the wide range.", key_changes: [{ path: 3 }] }, { run_id: "r3" });
  assert.equal(reviewed.key_changes.cited[0].note, "the core");
  await settleReview(factoryFor(text), reviewed, { status: "approve", reason: "Fine.", summary: "s", notes: "Cited the lines around it.", key_changes: [{ path: "a.js", start: 11, end: 12, note: "around it" }] }, { run_id: "r4" });
  assert.deepEqual(reviewed.key_changes.kept.map((item) => item.note), ["around it"]);

  const replayed = { id: "I-3", type: "change", risk: 2, approved_patch_id: "", review: { status: "approve", notes: "", highlights: [] }, key_changes: checkCited([{ path: "a.js", start: 10, end: 10, note: "the core" }], text) };
  const twin = { id: "I-4", type: "change", risk: 2, approved_patch_id: "", review: { status: "approve", notes: "", highlights: [] } };
  // Integrate replaced the patch (integrate-settle.mjs); the gates then
  // decide as for any reviewed patch, whatever the excerpts say.
  const replay = async (issue, patchText) => {
    const factory = factoryFor(patchText);
    factory.mergeDecision = (target, seen) => mergeDecision(factory, target, seen);
    issue.key_changes = takeKeyChanges(issue.key_changes, {}, patchText, "patch");
    issue.patch = { check: "passed", paths: ["a.js"] };
    await landOrReview(factory, issue, { id: "p1", paths: ["a.js"], lines: 2, change: "c1" });
    return issue;
  };
  await replay(replayed, later);
  await replay(twin, later);
  assert.equal(replayed.key_changes.kept.length, 0);
  assert.equal(replayed.key_changes.cited[0].start, 10);
  assert.deepEqual(replayed.merge, twin.merge);
  assert.equal(replayed.merge.auto, true);
});

test("the build prompt asks for key_changes and the review prompt checks that list", async () => {
  const build = readFileSync(new URL("../flows/build.jh", import.meta.url), "utf8");
  const review = readFileSync(new URL("../flows/review.jh", import.meta.url), "utf8");
  const prompt = review.slice(review.indexOf("def review_within("), review.indexOf("# The review stage."));
  assert.equal([...build.matchAll(/excerpts\.key_changes_rubric\(\)/g)].length, 2);
  assert.match(prompt, /key_changes/);
  assert.match(prompt, /Give \[\] to keep the\s+builder's list/);
  assert.match(prompt, /key_changes: \[\{ path: string, start: number, end: number, note: string \}\]/);
  assert.doesNotMatch(prompt, /- highlights:/);
  assert.doesNotMatch(prompt, /highlights: string/);
  const factory = {
    forAgent: (value) => value,
    withRequests: (_issue, value) => value,
    handoff: () => "/handoff/review.patch",
    referencedIssues: () => "",
  };
  const issue = {
    id: "I-1", title: "t", plan: "### Goal\nDo it.", body: "", type: "change", tier: "", effort: "",
    confidence: null, patch: { base_sha: "abc", check: "passed" },
    key_changes: { cited: [{ path: "a.js", start: 10, end: 12, note: "the limit" }], kept: [], dropped: 0 },
  };
  const [, args] = await stageCall(factory, "review", issue);
  assert.match(args.plan, /<builder_key_changes/);
  assert.match(args.plan, /a\.js:10-12 the limit/);
  issue.key_changes = null;
  const [, plain] = await stageCall(factory, "review", issue);
  assert.doesNotMatch(plain.plan, /builder_key_changes/);
});
