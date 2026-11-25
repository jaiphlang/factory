import assert from "node:assert/strict";
import { test } from "node:test";

import { compareReplay, filesMoved, forbiddenForChange, forbiddenForFlows, inspectPatch, patchFileSizes, sensitivePaths, workflowPaths } from "./patch.mjs";

test("a patch is read as data: paths, size, and an id that survives a rebase", () => {
  const patch = (line) => `From abc Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\n a.js | 2 +-\n\ndiff --git a/src/a.js b/src/a.js\nindex 1..2 100644\n--- a/src/a.js\n+++ b/src/a.js\n@@ -${line},2 +${line},2 @@\n ctx\n-old\n+new\n-- \n2.39.0\n`;
  const facts = inspectPatch(patch(1));
  assert.deepEqual(facts.paths, ["src/a.js"]);
  assert.deepEqual([facts.insertions, facts.deletions, facts.lines], [1, 1, 2]);
  assert.equal(inspectPatch(patch(40)).id, facts.id, "line numbers do not change the id");
  assert.notEqual(inspectPatch(patch(1).replace("+new", "+newer")).id, facts.id);
  const rename = inspectPatch("diff --git a/src/old.js b/.jaiph/new.jh\nrename from src/old.js\nrename to .jaiph/new.jh\n");
  assert.deepEqual(rename.paths, [".jaiph/new.jh", "src/old.js"], "both sides of a rename count");
});

test("a binary payload is part of the id, up to the next file or the signature", () => {
  const text = "diff --git a/src/a.js b/src/a.js\nindex 1..2 100644\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-old\n+new\n";
  const binary = (data, index = "1111111..2222222") => `From abc Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\n${text}diff --git a/img/logo.png b/img/logo.png\nindex ${index} 100644\nGIT binary patch\nliteral 12\n${data}\n\nliteral 10\nRcmZ?wbhEHbRA2xC2LJ$o0RR91\n\n-- \n2.39.0\n`;
  const facts = inspectPatch(binary("TcmZ?wbhEHbRA2xC2LJ$o0RR91"));
  assert.deepEqual([facts.insertions, facts.deletions], [1, 1], "binary lines are not counted");
  assert.deepEqual(facts.paths, ["img/logo.png", "src/a.js"]);
  assert.equal(inspectPatch(binary("TcmZ?wbhEHbRA2xC2LJ$o0RR91")).id, facts.id, "the same bytes keep the id");
  assert.equal(inspectPatch(binary("TcmZ?wbhEHbRA2xC2LJ$o0RR91", "3333333..4444444")).id, facts.id, "index lines are not hashed");
  assert.notEqual(inspectPatch(binary("TcmZ?wbhEHbRA2xC2LJ$o0RR92")).id, facts.id, "other bytes change the id");
  assert.equal(
    inspectPatch(binary("TcmZ?wbhEHbRA2xC2LJ$o0RR91").replace("2.39.0", "2.45.1\nliteral 3\nXYZ")).id,
    facts.id,
    "text after the signature is not payload",
  );
  // A text-only patch keeps the id it had before binary payloads were hashed.
  assert.equal(inspectPatch(text).id, "37bcbb453e031c60c4386c8e83e56877");
});

// One `git format-patch` mail around `body`; `trailer` is its signature.
const mail = (body, trailer = "-- \n2.39.0\n\n") => `From 0123456789abcdef0123456789abcdef01234567 Mon Sep 17 00:00:00 2001\nFrom: Jaiph Factory <factory@example.invalid>\nSubject: [PATCH] x\n\nBuilt by jaiph-factory task I-1.\n---\n src/a.js | 2 +-\n\n${body}${trailer}`;
// Two files; the first hunk deletes a line "- ", which is written "-- ".
const tricky = "diff --git a/src/a.js b/src/a.js\nindex 1..2 100644\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1,4 +1,3 @@\n ctx\n-- \n-old\n+new\n more\n@@ -10 +9 @@ function f() {\n-x\n+y\n\\ No newline at end of file\ndiff --git a/src/b.js b/src/b.js\nnew file mode 100644\nindex 0..3\n--- /dev/null\n+++ b/src/b.js\n@@ -0,0 +1 @@\n+b\n";
const plain = tricky.replace("-- \n", "-zz\n");

test("a well-formed patch keeps the id it had, with or without the signature", () => {
  const facts = inspectPatch(mail(plain));
  assert.equal(facts.malformed, "");
  assert.deepEqual(facts.paths, ["src/a.js", "src/b.js"]);
  assert.deepEqual([facts.insertions, facts.deletions], [3, 3], "the no-newline marker is not a line");
  assert.equal(facts.id, "40ee3114e52c41c2f9fa3e3c8a9c509c", "the id earlier approvals were stored with");
  assert.equal(inspectPatch(mail(plain, "")).id, facts.id, "a patch written with --no-signature");
  assert.equal(inspectPatch(plain).id, facts.id, "a bare git diff");
  assert.equal(inspectPatch(mail(plain, "-- \n2.39.3 (Apple Git-146)\n\n")).malformed, "");
  assert.equal(inspectPatch(plain.replace("\n ctx\n", "\n\n")).malformed, "", "git reads an empty line in a hunk as context");
});

test("a deleted \"- \" line is counted and hashed with everything after it", () => {
  const facts = inspectPatch(mail(tricky));
  assert.equal(facts.malformed, "");
  assert.deepEqual(facts.paths, ["src/a.js", "src/b.js"]);
  assert.equal(facts.lines, inspectPatch(mail(plain)).lines);
  assert.notEqual(facts.id, inspectPatch(mail(plain)).id);
  assert.notEqual(facts.id, "aaf0728d8beb05a49130f62822bf5fa4", "the id of the earlier reading, which stopped at that line");
  assert.notEqual(inspectPatch(mail(tricky.replace("+b\n", "+c\n"))).id, facts.id, "a later file is hashed too");
});

test("text git am would apply but the reading would not see makes a patch malformed", () => {
  const signature = "-- \n2.39.0\n--- a/.jaiph/x\n+++ b/.jaiph/x\n@@ -0,0 +1 @@\n+evil\n";
  const cases = {
    "a signature carrying a diff": mail(plain, signature),
    "a signature carrying a git diff": mail(plain, "-- \ndiff --git a/.jaiph/x b/.jaiph/x\n"),
    "a second mail": mail(plain) + mail("diff --git a/.jaiph/x b/.jaiph/x\n--- a/.jaiph/x\n+++ b/.jaiph/x\n@@ -1 +1 @@\n-a\n+b\n"),
    "a second mail with no signature between": mail(plain, "") + mail(plain),
    "a diff header git does not write": mail(`${plain}diff -u .jaiph/x .jaiph/x\n`),
    "a traditional diff after a hunk": mail(`${plain}--- a/.jaiph/x\n+++ b/.jaiph/x\n@@ -1 +1 @@\n-a\n+b\n`),
    "a hunk after a blank line": mail(plain.replace("+b\n", "+b\n\n@@ -1 +1 @@\n-a\n+b\n")),
    "a diff in the mail before the first file": mail(`--- a/.jaiph/x\n+++ b/.jaiph/x\n@@ -1 +1 @@\n-a\n+b\n${plain}`),
    "a hunk shorter than its counts": mail(plain.replace(" more\n", "")),
    "a patch that ends inside a hunk": plain.replace("+b\n", ""),
    "text after the version": mail(plain, "-- \n2.39.0\nthanks\n"),
  };
  for (const [name, text] of Object.entries(cases)) assert.notEqual(inspectPatch(text).malformed, "", name);
  assert.match(inspectPatch(mail(plain, signature)).malformed, /^line \d+ follows the signature: "--- a\/\.jaiph\/x"$/);
});

test("file sizes come from the same reading and leave the signature out", () => {
  assert.deepEqual(patchFileSizes(mail(plain)), [
    { path: "src/a.js", bytes: Buffer.byteLength(plain.slice(0, plain.indexOf("diff --git a/src/b.js"))) },
    { path: "src/b.js", bytes: Buffer.byteLength(plain.slice(plain.indexOf("diff --git a/src/b.js"))) },
  ]);
});

test("sensitive paths are recognised, including your own prefixes", () => {
  assert.equal(sensitivePaths([".github/workflows/ci.yml", "src/a.js", "deploy/x.sh"], ["deploy/"]).length, 2);
});

test("protected paths match in any case and Unicode form", () => {
  const cased = [".JAIPH/factory/flows/x.jh", ".Jaiph/factory/flows/x.jh", "\uFF0Ejaiph/x.jh", "\uFF0E\uFF2A\uFF21\uFF29\uFF30\uFF28/x.jh"];
  assert.deepEqual(forbiddenForChange([...cased, "src/jaiph.js", ".jaiphrc"]), cased);
  assert.deepEqual(forbiddenForChange([".JAIPH"]), [".JAIPH"]);
  assert.equal(sensitivePaths([".GITHUB/workflows/ci.yml", ".Jaiph/x", "DOCKERFILE", "src/jaiph.js"]).length, 3);
  assert.deepEqual(sensitivePaths(["Deploy/x.sh", "src/a.js"], ["deploy/"]), ["Deploy/x.sh (listed in policy.sensitive_paths)"]);
  assert.deepEqual(sensitivePaths(["deploy/x.sh"], ["DEPLOY/"]).length, 1);
  assert.deepEqual(workflowPaths([".JAIPH/factory/flows/x.jh", "FLOWS/a.jh", "src/jaiph.js"], ".jaiph/factory/flows"), [".JAIPH/factory/flows/x.jh"]);
  assert.deepEqual(workflowPaths(["FLOWS/a.jh"], "flows"), ["FLOWS/a.jh"]);
});

test("a workflow edit stays out of the runtime directories in any case", () => {
  assert.deepEqual(forbiddenForFlows([".jaiph/RUNS/x", ".jaiph/factory/STATE/ledger", ".jaiph/Tmp/a", ".JAIPH/factory/flows/x.jh", ".jaiph/factory/flows/x.jh"]),
    [".jaiph/RUNS/x", ".jaiph/factory/STATE/ledger", ".jaiph/Tmp/a", ".JAIPH/factory/flows/x.jh"]);
});

const hunk = (file, body, header = "@@ -1,3 +1,2 @@") => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n${header}\n${body}`;

test("a deleted \"- \" line does not end the hunk or hide what follows", () => {
  const trick = hunk("a.txt", " keep\n-- \n-gone\n+new\n", "@@ -1,3 +1,2 @@") + hunk("b.txt", "-one\n-two\n+x\n", "@@ -1,2 +1 @@");
  const plain = hunk("a.txt", " keep\n-x\n-gone\n+new\n", "@@ -1,3 +1,2 @@") + hunk("b.txt", "-one\n-two\n+x\n", "@@ -1,2 +1 @@");
  const cut = hunk("a.txt", " keep\n", "@@ -1,3 +1,2 @@");
  assert.equal(inspectPatch(trick).lines, 6);
  assert.equal(inspectPatch(trick).lines, inspectPatch(plain).lines);
  assert.notEqual(inspectPatch(trick).id, inspectPatch(cut).id);
  assert.deepEqual(inspectPatch(trick).paths, ["a.txt", "b.txt"]);
});

test("a format-patch trailer after the last hunk is ignored", () => {
  const text = hunk("a.txt", " keep\n-gone\n+new\n", "@@ -1,2 +1,2 @@") + "-- \n2.43.0\n\n";
  assert.equal(inspectPatch(text).lines, 2);
  assert.equal(inspectPatch(text).id, inspectPatch(text.replace("-- \n2.43.0\n\n", "")).id);
});

test("a \\ No newline marker does not use up the hunk counts", () => {
  const text = hunk("a.txt", "-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n", "@@ -1 +1 @@") + "-- \n2.43.0\n";
  assert.equal(inspectPatch(text).lines, 2);
});

const jaiph = "diff --git a/.jaiph/x b/.jaiph/x\n--- a/.jaiph/x\n+++ b/.jaiph/x\n@@ -1 +1 @@\n-a\n+b\n";

test("a second mail, or a diff header in another form, is malformed", () => {
  const second = inspectPatch(mail(plain) + mail(jaiph));
  assert.match(second.malformed, /^line \d+ starts a second mail: "From 0123456789abcdef/);
  assert.match(inspectPatch(mail(plain, "") + mail(jaiph)).malformed, /starts a second mail/);
  const prefixed = inspectPatch(mail("diff --git i/src/a.js w/src/a.js\n--- i/src/a.js\n+++ w/src/a.js\n@@ -1 +1 @@\n-a\n+b\n"));
  assert.match(prefixed.malformed, /is a diff header git does not write/);
  assert.match(inspectPatch(mail(plain.replace("--- a/src/a.js", "--- i/src/a.js"))).malformed, /names a path its diff header does not/);
});

test("git am's path for a file is the one read, or the patch is malformed", () => {
  const cases = {
    "--- naming another file": plain.replace("--- a/src/a.js\n+++ b/src/a.js", "--- a/.jaiph/x\n+++ b/.jaiph/x"),
    "+++ naming another file": plain.replace("+++ b/src/b.js", "+++ b/.jaiph/x"),
    "a rename to another path": "diff --git a/src/a.js b/src/b.js\nsimilarity index 100%\nrename from src/a.js\nrename to .jaiph/x\n",
    "a copy from another path": "diff --git a/src/a.js b/src/b.js\nsimilarity index 100%\ncopy from .jaiph/x\ncopy to src/b.js\n",
    "a path with a . part": "diff --git a/./.jaiph/x b/./.jaiph/x\nold mode 100644\nnew mode 100755\n",
    "a path with an empty part": "diff --git a/.jaiph/factory//state/x b/.jaiph/factory//state/x\nold mode 100644\nnew mode 100755\n",
    "a broken quoted path": 'diff --git "a/x\\q" "b/x\\q"\nold mode 100644\nnew mode 100755\n',
  };
  for (const [name, text] of Object.entries(cases)) assert.notEqual(inspectPatch(mail(text)).malformed, "", name);
  const encoded = mail(plain).replace("Subject: [PATCH] x\n", "Subject: [PATCH] x\nContent-Transfer-Encoding: quoted-printable\n");
  assert.match(inspectPatch(encoded).malformed, /makes git am decode the mail/);
  assert.notEqual(inspectPatch(mail(plain).replace("Subject: [PATCH] x\n", "Subject: [PATCH] x\nContent-Type: multipart/mixed; boundary=b\n")).malformed, "");
  const utf8 = mail(plain).replace("Subject: [PATCH] x\n", "Subject: [PATCH] x\nContent-Type: text/plain; charset=UTF-8\nContent-Transfer-Encoding: 8bit\n");
  assert.equal(inspectPatch(utf8).malformed, "", "what git writes for a non-ASCII mail");
});

test("quoted and spaced paths are read as git am reads them", () => {
  const octal = inspectPatch(mail('diff --git "a/\\056jaiph/x" "b/\\056jaiph/x"\n--- "a/\\056jaiph/x"\n+++ "b/\\056jaiph/x"\n@@ -1 +1 @@\n-a\n+b\n'));
  assert.equal(octal.malformed, "");
  assert.deepEqual(octal.paths, [".jaiph/x"]);
  assert.deepEqual(forbiddenForChange(octal.paths), [".jaiph/x"]);
  // As git writes them: a rename of a path with spaces, a quote, non-ASCII.
  const text = 'diff --git a/a b b/c d\nsimilarity index 66%\nrename from a b\nrename to c d\nindex 1..2 100644\n--- a/a b\t\n+++ b/c d\t\n@@ -1 +1,2 @@\n 1\n+3\n' +
    'diff --git "a/t\\"q" "b/t\\"q"\nindex 1..2 100644\n--- "a/t\\"q"\n+++ "b/t\\"q"\n@@ -1 +1,2 @@\n q\n+5\n' +
    'diff --git "a/\\303\\251 x" "b/\\303\\251 x"\nindex 1..2 100644\n--- "a/\\303\\251 x"\t\n+++ "b/\\303\\251 x"\t\n@@ -1 +1,2 @@\n 2\n+4\n';
  const facts = inspectPatch(mail(text));
  assert.equal(facts.malformed, "");
  assert.deepEqual(facts.paths, ["a b", "c d", "t\"q", "é x"]);
  // A header that splits more than one way keeps every reading until the
  // lines below it pick one.
  assert.deepEqual(inspectPatch("diff --git a/x b/y b/x b/y\nold mode 100644\nnew mode 100755\n").paths, ["x", "x b/y", "x b/y b/x", "y", "y b/x b/y"]);
  assert.deepEqual(inspectPatch("diff --git a/x b/y b/x b/y\n--- a/x b/y\n+++ b/x b/y\n@@ -1 +1 @@\n-a\n+b\n").paths, ["x b/y"]);
});

// One file's diff from its hunks, each [header, body].
const diff = (file, ...hunks) => `diff --git a/${file} b/${file}\nindex 1..2 100644\n--- a/${file}\n+++ b/${file}\n${hunks.map(([header, body]) => `${header}\n${body}`).join("")}`;
const approvedA = diff("src/a.js", ["@@ -10,7 +10,7 @@ function f() {", " one\n two\n three\n-old\n+new\n four\n five\n six\n"]);

test("the change id leaves out the lines around a hunk, and nothing else", () => {
  const facts = inspectPatch(approvedA);
  // Another patch edited the lines next to the hunk; the line numbers moved.
  const around = inspectPatch(diff("src/a.js", ["@@ -14,7 +14,7 @@ function g() {", " one\n TWO\n 3\n-old\n+new\n four\n 5\n six\n"]));
  assert.notEqual(around.id, facts.id, "the patch id still sees the context");
  assert.equal(around.change, facts.change);
  assert.notEqual(inspectPatch(approvedA.replace("+new", "+newer")).change, facts.change, "an added line");
  assert.notEqual(inspectPatch(approvedA.replace("-old", "-older")).change, facts.change, "a removed line");
  assert.notEqual(inspectPatch(approvedA.replace("-old\n+new\n", "-old\n+new\n+more\n").replace("+10,7", "+10,8")).change, facts.change, "one more line");
  assert.equal(inspectPatch(approvedA.replace("+new", "+new  ")).change, facts.change, "trailing whitespace is trimmed, as in the id");
  assert.notEqual(inspectPatch(approvedA.replaceAll("src/a.js", "src/b.js")).change, facts.change, "the path");
});

test("a hunk that splits or merges on a replay keeps the change id", () => {
  const merged = inspectPatch(diff("src/a.js", ["@@ -1,9 +1,9 @@", " a\n-b\n+B\n c\n d\n e\n f\n g\n-h\n+H\n i\n"]));
  const split = inspectPatch(diff("src/a.js", ["@@ -1,3 +1,3 @@", " a\n-b\n+B\n c\n"], ["@@ -20,3 +20,3 @@", " g\n-h\n+H\n i\n"]));
  assert.equal(split.change, merged.change);
  assert.notEqual(split.id, merged.id);
});

test("order, renames, modes and binary bytes change the change id", () => {
  const two = diff("src/a.js", ["@@ -1,3 +1,3 @@", " a\n-b\n+B\n c\n"], ["@@ -20,3 +20,3 @@", " g\n-h\n+H\n i\n"]);
  const swapped = diff("src/a.js", ["@@ -1,3 +1,3 @@", " a\n-h\n+H\n c\n"], ["@@ -20,3 +20,3 @@", " g\n-b\n+B\n i\n"]);
  assert.notEqual(inspectPatch(swapped).change, inspectPatch(two).change, "the same lines in another order");
  const other = diff("src/b.js", ["@@ -1 +1 @@", "-x\n+y\n"]);
  assert.notEqual(inspectPatch(other + approvedA).change, inspectPatch(approvedA + other).change, "the same files in another order");
  // A pure move: the line leaves one place and arrives at another.
  const down = diff("src/a.js", ["@@ -1,3 +1,2 @@", " a\n-x\n b\n"], ["@@ -20,2 +19,3 @@", " g\n+x\n i\n"]);
  const up = diff("src/a.js", ["@@ -1,2 +1,3 @@", " a\n+x\n b\n"], ["@@ -20,3 +21,2 @@", " g\n-x\n i\n"]);
  assert.notEqual(inspectPatch(down).change, inspectPatch(up).change, "a move down is not a move up");
  assert.notEqual(inspectPatch(down).change, inspectPatch(diff("src/a.js", ["@@ -1,3 +1,3 @@", " a\n-x\n+x\n b\n"])).change, "a move is not an edit in place");
  const rename = (to) => `diff --git a/src/a.js b/${to}\nsimilarity index 90%\nrename from src/a.js\nrename to ${to}\nindex 1..2 100644\n--- a/src/a.js\n+++ b/${to}\n@@ -1 +1 @@\n-x\n+y\n`;
  assert.notEqual(inspectPatch(rename("src/b.js")).change, inspectPatch(rename("src/c.js")).change, "a rename to another path");
  const mode = (to) => `diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode ${to}\n`;
  assert.notEqual(inspectPatch(mode("100755")).change, inspectPatch(mode("120000")).change, "another mode");
  assert.notEqual(inspectPatch(mode("100755") + approvedA).change, inspectPatch(approvedA).change, "a mode change added");
  const binary = (data) => `diff --git a/img/a.png b/img/a.png\nindex 1..2 100644\nGIT binary patch\nliteral 12\n${data}\n\nliteral 0\nHcmV?d00001\n\n`;
  assert.notEqual(inspectPatch(binary("TcmZ?wbhEHbRA2xC2LJ$o0RR91")).change, inspectPatch(binary("TcmZ?wbhEHbRA2xC2LJ$o0RR92")).change, "other bytes");
  const eof = (marker) => diff("src/a.js", ["@@ -1 +1 @@", `-x\n+y\n${marker}`]);
  assert.notEqual(inspectPatch(eof("\\ No newline at end of file\n")).change, inspectPatch(eof("")).change, "a newline at the end of an added line");
});

test("a replay compares with the approval as the same patch, only context, or changed", () => {
  const facts = inspectPatch(approvedA);
  const around = inspectPatch(approvedA.replace(" two\n", " TWO\n"));
  assert.equal(compareReplay({ id: facts.id, change: facts.change }, facts), "same");
  assert.equal(compareReplay({ id: facts.id, change: facts.change }, around), "context");
  assert.equal(compareReplay({ id: facts.id, change: "" }, around), "changed", "an approval stored before change ids");
  assert.equal(compareReplay({ id: facts.id }, facts), "same");
  assert.equal(compareReplay({ id: facts.id, change: facts.change }, inspectPatch(approvedA.replace("+new", "+newer"))), "changed");
  assert.equal(compareReplay({ id: "", change: facts.change }, around), "changed", "no approval");
  const other = diff("src/b.js", ["@@ -1 +1 @@", "-x\n+y\n"]);
  assert.deepEqual(filesMoved(inspectPatch(approvedA + other), inspectPatch(approvedA.replace(" two\n", " TWO\n") + other)), ["src/a.js"]);
});
