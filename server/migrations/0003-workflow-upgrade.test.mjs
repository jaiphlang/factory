import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { openLedger } from "../boot.mjs";
import { CURRENT_SCHEMA } from "../core/schema.mjs";
import { Store } from "../ledger/index.mjs";
import { previousInstallRoot, REWIRE_LIMIT } from "./workflow-upgrade-merge.mjs";
import { diffFromResult, id, openWorkflowUpgrade, relabelDiff, touches, up } from "./0003-workflow-upgrade.mjs";

const dirs = [];
const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "0003-workflow-upgrade");
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function fresh() {
  const state = mkdtempSync(join(tmpdir(), "m0003-"));
  dirs.push(state);
  mkdirSync(join(state, "ledger"), { recursive: true });
  writeFileSync(join(state, "version.json"), `${JSON.stringify({ schema_version: 2, factory_version: "0.0.0" }, null, 2)}\n`);
  return state;
}

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function hashText(text) {
  return createHash("sha256").update(text).digest("hex");
}

function stage({ record = true } = {}) {
  const state = fresh();
  const clone = join(state, "clone");
  const home = join(state, "home");
  cpSync(join(fixture, "clone"), clone, { recursive: true });
  cpSync(join(fixture, "home"), home, { recursive: true });
  const example = join(clone, ".jaiph", "factory", "flows", "example.jh");
  const same = join(clone, ".jaiph", "factory", "flows", "same.jh");
  const shipped = join(clone, ".jaiph", "factory", "shipped.json");
  if (record) {
    const files = {
      "flows/example.jh": hashFile(example),
      "flows/same.jh": hashFile(same),
    };
    writeFileSync(shipped, `${JSON.stringify({ files }, null, 2)}\n`);
  }
  return { state, clone, home, example, same, shipped };
}

function writeRecord(shipped, files) {
  writeFileSync(shipped, `${JSON.stringify({ files }, null, 2)}\n`);
}

function bytes(paths) {
  return paths.map((path) => readFileSync(path));
}

function issuesOf(state) {
  return new Store(join(state, "ledger")).listIssues();
}

function writtenAcross(issues) {
  const ordered = [...issues].sort((a, b) => (a.id < b.id ? -1 : 1));
  let file = "";
  for (const issue of ordered) {
    const re = /(?:Write this file:|Append to this file:)\n\n(`{3,})\n([\s\S]*?)\n\1/g;
    let match = re.exec(issue.body);
    while (match) {
      file += `${match[2]}\n`;
      match = re.exec(issue.body);
    }
  }
  return file;
}

test("a workflow change opens one upgrade issue and the flow files stay byte-identical", async () => {
  assert.equal(id, "0003-workflow-upgrade");
  assert.deepEqual(touches, ["ledger"]);
  const { state, clone, home, example, same, shipped } = stage();
  const before = bytes([example, same, shipped]);
  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  assert.deepEqual(bytes([example, same, shipped]), before);
  const store = new Store(join(state, "ledger"));
  const issues = store.listIssues();
  assert.equal(issues.length, 1);
  const issue = issues[0];
  assert.equal(issue.title, "Upgrade the workflows");
  assert.equal(issue.type, "flows");
  assert.equal(issue.state, "ready");
  assert.equal(issue.safety, 1);
  assert.equal(issue.fingerprint, "workflow-upgrade:0.1.0");
  assert.match(issue.body, /were not changed/);
  assert.match(issue.body, /three-way merge/i);
  assert.match(issue.body, /\.jaiph\/factory\/flows\/example\.jh/);
  assert.match(issue.body, /Upstream change \(previous shipped → this release\)/);
  assert.match(issue.body, /-old line/);
  assert.match(issue.body, /\+new line/);
  assert.match(issue.body, /Write this file:/);
  assert.match(issue.body, /new line/);
  assert.equal(issue.body.includes("unchanged-token"), false);
  assert.equal(issue.body.includes("same.jh"), false);
  assert.equal(issue.body.includes(clone), false);
  assert.equal(issue.body.includes(home), false);
  assert.equal(issue.plan, issue.body);

  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  assert.equal(readdirSync(join(state, "ledger", "issues")).filter((name) => name.endsWith(".md")).length, 1);
  assert.deepEqual(bytes([example, same, shipped]), before);
  const again = new Store(join(state, "ledger"));
  await up({ store: again, cloneDir: clone, home, factoryJson: "", factoryVersion: "0.1.0" });
  assert.equal(again.listIssues().length, 1, "the same release does not open another issue");
  await openWorkflowUpgrade({ store: again, cloneDir: clone, home, factoryJson: "", factoryVersion: "0.2.0" });
  assert.equal(again.listIssues().length, 2, "a later release can open its own issue");
  assert.deepEqual(bytes([example, same, shipped]), before);
});

test("a customized copy keeps its change and gains the shipped change", async () => {
  const { state, clone, home, example, same, shipped } = stage();
  const base = "shared start\nshared end\n";
  const ours = "shared start\nproject only\nshared end\n";
  const theirs = "shared start\nshared end\nshipped only\n";
  writeFileSync(example, ours);
  writeFileSync(join(home, "flows", "example.jh"), theirs);
  writeRecord(shipped, { "flows/example.jh": hashText(base), "flows/same.jh": hashFile(same) });
  const aside = previousInstallRoot(home);
  mkdirSync(join(aside, "flows"), { recursive: true });
  writeFileSync(join(aside, "flows", "example.jh"), base);

  const before = bytes([example, same, shipped]);
  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  assert.deepEqual(bytes([example, same, shipped]), before);
  const issue = issuesOf(state)[0];
  assert.match(issue.body, /project only/);
  assert.match(issue.body, /shipped only/);
  assert.match(issue.body, /Write this file:/);
  assert.equal(issue.body.includes("could not be merged"), false);
  const merged = issue.body.match(/Write this file:\n\n```\n([\s\S]*?)\n```/);
  assert.ok(merged, "clean merge names the file to write");
  assert.equal(merged[1], "shared start\nproject only\nshared end\nshipped only");
  assert.match(issue.body, /Upstream change \(previous shipped → this release\)/);
  assert.equal(issue.body.includes("-project only"), false, "upstream is old shipped vs new shipped, not the copy");
  assert.match(issue.body, /\+shipped only/);
});

test("a conflicting change is reported with both sides, not resolved", async () => {
  const { state, clone, home, example, same, shipped } = stage();
  const base = "shared\n";
  const ours = "mine\n";
  const theirs = "theirs\n";
  writeFileSync(example, ours);
  writeFileSync(join(home, "flows", "example.jh"), theirs);
  writeRecord(shipped, { "flows/example.jh": hashText(base), "flows/same.jh": hashFile(same) });
  const aside = previousInstallRoot(home);
  mkdirSync(join(aside, "flows"), { recursive: true });
  writeFileSync(join(aside, "flows", "example.jh"), base);

  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  const issue = issuesOf(state)[0];
  assert.match(issue.body, /could not be merged automatically/);
  assert.match(issue.body, /Your copy:/);
  assert.match(issue.body, /Shipped in this release:/);
  assert.match(issue.body, /```\nmine\n```/);
  assert.match(issue.body, /```\ntheirs\n```/);
  assert.equal(issue.body.includes("Write this file:"), false);
  assert.match(issue.body, /Upstream change \(previous shipped → this release\)/);
});

test("no shipped record opens no issue, and a second call still does not", async () => {
  const { state, clone, home, example, same } = stage({ record: false });
  const before = bytes([example, same]);
  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  assert.deepEqual(bytes([example, same]), before);
  assert.equal(existsSyncIssue(state), false);
  const store = new Store(join(state, "ledger"));
  await up({ store, cloneDir: clone, home, factoryJson: "", factoryVersion: "0.1.0" });
  assert.equal(store.listIssues().length, 0);
});

function existsSyncIssue(state) {
  const dir = join(state, "ledger", "issues");
  try {
    return readdirSync(dir).some((name) => name.endsWith(".md"));
  } catch {
    return false;
  }
}

test("a hunk line whose text starts with ++ or -- stays in the diff", async () => {
  const raw = [
    "diff --git a/abs/old b/abs/new",
    "--- a/abs/old",
    "+++ b/abs/new",
    "@@ -1,2 +1,2 @@",
    "--- kept minus",
    "+++ kept plus",
    " ordinary",
  ].join("\n");
  const labelled = relabelDiff(raw, "flows/example.jh");
  assert.equal(labelled.includes("abs/"), false);
  assert.match(labelled, /^diff --git a\/flows\/example\.jh b\/flows\/example\.jh$/m);
  assert.match(labelled, /^--- a\/flows\/example\.jh$/m);
  assert.match(labelled, /^\+\+\+ b\/flows\/example\.jh$/m);
  assert.match(labelled, /^--- kept minus$/m);
  assert.match(labelled, /^\+\+\+ kept plus$/m);
  const cut = diffFromResult({ error: new Error("stdout maxBuffer length exceeded"), status: null, stdout: raw }, "flows/example.jh");
  assert.deepEqual(cut, { error: "stdout maxBuffer length exceeded" });

  const { state, clone, home, example, same, shipped } = stage();
  const local = "-- kept minus\nordinary\n";
  const shippedText = "++ kept plus\nordinary\n";
  writeFileSync(example, local);
  writeFileSync(join(home, "flows", "example.jh"), shippedText);
  writeRecord(shipped, { "flows/example.jh": hashText(local), "flows/same.jh": hashFile(same) });
  const before = bytes([example, same, shipped, join(home, "flows", "example.jh")]);
  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  assert.deepEqual(bytes([example, same, shipped, join(home, "flows", "example.jh")]), before);
  const issue = issuesOf(state)[0];
  const lines = issue.body.split("\n");
  assert.equal(lines.filter((line) => line === "--- kept minus").length, 1);
  assert.equal(lines.filter((line) => line === "+++ kept plus").length, 1);
  assert.equal(lines.filter((line) => line.startsWith("--- a/")).length, 1);
  assert.equal(lines.filter((line) => line.startsWith("+++ b/")).length, 1);
  assert.equal(issue.body.includes(clone), false);
  assert.equal(issue.body.includes(home), false);
  assert.equal(issue.body.includes("same.jh"), false);
  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  assert.equal(issuesOf(state).length, 1);
});

test("a large multi-file upgrade splits per file with no truncation", async () => {
  const { state, clone, home, example, same, shipped } = stage();
  const pad = (label) => Array.from({ length: 400 }, (_, i) => `${label} ${String(i).padStart(4, "0")} ${"x".repeat(40)}`).join("\n") + "\n";
  const oldA = pad("oldA");
  const newA = pad("newA");
  const oldB = pad("oldB");
  const newB = pad("newB");
  writeFileSync(example, oldA);
  writeFileSync(same, oldB);
  writeFileSync(join(home, "flows", "example.jh"), newA);
  writeFileSync(join(home, "flows", "same.jh"), newB);
  writeRecord(shipped, { "flows/example.jh": hashText(oldA), "flows/same.jh": hashText(oldB) });
  const before = bytes([example, same, shipped]);
  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  assert.deepEqual(bytes([example, same, shipped]), before);
  const filed = issuesOf(state);
  assert.ok(filed.length >= 2, "oversized combined body becomes one issue per file");
  assert.equal(filed.some((issue) => issue.body.includes("… (truncated)")), false);
  const prints = new Set(filed.map((issue) => issue.fingerprint));
  assert.ok(prints.has("workflow-upgrade:0.1.0:flows/example.jh"));
  assert.ok(prints.has("workflow-upgrade:0.1.0:flows/same.jh"));
  for (const issue of filed) {
    assert.ok(issue.body.length <= REWIRE_LIMIT, `rewire clips at ${REWIRE_LIMIT}; this body is ${issue.body.length}`);
    assert.equal(issue.body.includes("… (truncated)"), false);
  }
  const exampleIssues = filed.filter((issue) => issue.fingerprint === "workflow-upgrade:0.1.0:flows/example.jh" || issue.fingerprint.startsWith("workflow-upgrade:0.1.0:flows/example.jh:"));
  const sameIssues = filed.filter((issue) => issue.fingerprint === "workflow-upgrade:0.1.0:flows/same.jh" || issue.fingerprint.startsWith("workflow-upgrade:0.1.0:flows/same.jh:"));
  assert.equal(writtenAcross(exampleIssues), newA);
  assert.equal(writtenAcross(sameIssues), newB);
  for (const group of [exampleIssues, sameIssues]) {
    const ordered = [...group].sort((a, b) => (a.id < b.id ? -1 : 1));
    for (let i = 1; i < ordered.length; i += 1) assert.equal(ordered[i].after, ordered[i - 1].id);
  }
  assert.match(filed.map((issue) => issue.body).join("\n"), /Upstream change \(previous shipped → this release\)/);
  assert.match(filed.map((issue) => issue.body).join("\n"), /-oldA 0000/);
  assert.match(filed.map((issue) => issue.body).join("\n"), /-oldB 0399/);
  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  assert.equal(issuesOf(state).length, filed.length, "the same release does not re-file split issues");
});

test("a merge that cannot run is filed without guessing, and does not refuse to start", async () => {
  const broken = stage();
  const intact = bytes([broken.example, broken.same, broken.shipped]);
  const bin = join(broken.state, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), "#!/bin/sh\necho 'diff failed: fixture' >&2\nexit 2\n", { mode: 0o755 });
  chmodSync(join(bin, "git"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}${path ? `:${path}` : ""}`;
  try {
    await openLedger({ stateDir: broken.state, factoryVersion: "0.1.0", cloneDir: broken.clone, home: broken.home });
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  }
  assert.deepEqual(bytes([broken.example, broken.same, broken.shipped]), intact);
  assert.equal(JSON.parse(readFileSync(join(broken.state, "version.json"), "utf8")).schema_version, CURRENT_SCHEMA);
  const store = new Store(join(broken.state, "ledger"));
  const filed = store.listIssues();
  assert.equal(filed.length, 1);
  assert.equal(filed[0].fingerprint, "workflow-upgrade:0.1.0");
  assert.match(filed[0].body, /The upgrade could not be built/);
  assert.match(filed[0].body, /could not upgrade \.jaiph\/factory\/flows\/example\.jh: diff failed: fixture/);
  assert.equal(filed[0].body.includes("Write this file:"), false);
  assert.equal(filed[0].body.includes("match the diff"), false);
  assert.equal(filed[0].body.includes(broken.clone), false);
  assert.equal(filed[0].body.includes(broken.home), false);
  await openLedger({ stateDir: broken.state, factoryVersion: "0.1.0", cloneDir: broken.clone, home: broken.home });
  await up({ store, cloneDir: broken.clone, home: broken.home, factoryJson: "", factoryVersion: "0.1.0" });
  assert.equal(store.listIssues().length, 1, "a repeat start does not open another issue");
  assert.deepEqual(bytes([broken.example, broken.same, broken.shipped]), intact);
});

test("several conflicts in one file are shown with both sides", async () => {
  const { state, clone, home, example, same, shipped } = stage();
  const gap = Array.from({ length: 8 }, () => "keep").join("\n");
  const base = `top\n${gap}\nbottom\n`;
  const ours = `TOP\n${gap}\nBOTTOM\n`;
  const theirs = `top2\n${gap}\nbottom2\n`;
  writeFileSync(example, ours);
  writeFileSync(join(home, "flows", "example.jh"), theirs);
  writeRecord(shipped, { "flows/example.jh": hashText(base), "flows/same.jh": hashFile(same) });
  const aside = previousInstallRoot(home);
  mkdirSync(join(aside, "flows"), { recursive: true });
  writeFileSync(join(aside, "flows", "example.jh"), base);

  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  const issue = issuesOf(state)[0];
  assert.match(issue.body, /could not be merged automatically/);
  assert.match(issue.body, /Your copy:/);
  assert.match(issue.body, /Shipped in this release:/);
  assert.match(issue.body, /TOP/);
  assert.match(issue.body, /BOTTOM/);
  assert.match(issue.body, /top2/);
  assert.match(issue.body, /bottom2/);
  assert.equal(issue.body.includes("Write this file:"), false);
  assert.equal(issue.body.includes("could not upgrade"), false);
  assert.match(issue.body, /Upstream change \(previous shipped → this release\)/);
});

test("a fence inside the copied file does not end the block to write", async () => {
  const { state, clone, home, example, same, shipped } = stage();
  const base = "start\nmiddle\nend\n";
  const ours = "start\nproject only\n```\nkeep this\n```\nmiddle\nend\n";
  const theirs = "start\nmiddle\nend\nshipped only\n";
  writeFileSync(example, ours);
  writeFileSync(join(home, "flows", "example.jh"), theirs);
  writeRecord(shipped, { "flows/example.jh": hashText(base), "flows/same.jh": hashFile(same) });
  const aside = previousInstallRoot(home);
  mkdirSync(join(aside, "flows"), { recursive: true });
  writeFileSync(join(aside, "flows", "example.jh"), base);

  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  const issue = issuesOf(state)[0];
  const written = writtenAcross([issue]);
  assert.match(written, /project only/);
  assert.match(written, /```\nkeep this\n```/);
  assert.match(written, /shipped only/);
  assert.equal(issue.body.includes("… (truncated)"), false);
});

test("a clean upgrade of a file larger than the rewire clip stays whole for rewire", async () => {
  const { state, clone, home, example, same, shipped } = stage();
  const pad = `${"x".repeat(80)}\n`.repeat(900);
  const base = pad;
  const ours = `project only\n${pad}`;
  const theirs = `${pad}shipped only\n`;
  writeFileSync(example, ours);
  writeFileSync(join(home, "flows", "example.jh"), theirs);
  writeRecord(shipped, { "flows/example.jh": hashText(base), "flows/same.jh": hashFile(same) });
  const aside = previousInstallRoot(home);
  mkdirSync(join(aside, "flows"), { recursive: true });
  writeFileSync(join(aside, "flows", "example.jh"), base);

  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  const filed = issuesOf(state);
  assert.ok(filed.length >= 1);
  assert.ok(filed.length <= 2, "a small change to a large file is a patch, not the whole file");
  for (const issue of filed) {
    assert.ok(issue.body.length <= REWIRE_LIMIT, `rewire clips at ${REWIRE_LIMIT}; this body is ${issue.body.length}`);
    assert.equal(issue.body.includes("… (truncated)"), false);
    assert.equal(issue.body.includes("-project only"), false);
  }
  const all = filed.map((issue) => issue.body).join("\n");
  assert.match(all, /Apply this patch to the current file:/);
  assert.match(all, /\+shipped only/);
  assert.match(all, /Upstream change \(previous shipped → this release\)/);
  assert.equal(all.includes("x".repeat(500)), false, "the whole file is not embedded");
  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  assert.equal(issuesOf(state).length, filed.length, "the same release does not re-file");
});

test("a merge-file failure still shows both sides", async () => {
  const broken = stage();
  const base = "shared\n";
  writeFileSync(broken.example, "mine\n");
  writeFileSync(join(broken.home, "flows", "example.jh"), "theirs\n");
  writeRecord(broken.shipped, { "flows/example.jh": hashText(base), "flows/same.jh": hashFile(broken.same) });
  const aside = previousInstallRoot(broken.home);
  mkdirSync(join(aside, "flows"), { recursive: true });
  writeFileSync(join(aside, "flows", "example.jh"), base);
  const bin = join(broken.state, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), "#!/bin/sh\nif [ \"$1\" = \"merge-file\" ]; then\n  echo 'merge-file failed: fixture' >&2\n  exit 129\nfi\nexec /usr/bin/git \"$@\"\n", { mode: 0o755 });
  chmodSync(join(bin, "git"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}${path ? `:${path}` : ""}`;
  try {
    await openLedger({ stateDir: broken.state, factoryVersion: "0.1.0", cloneDir: broken.clone, home: broken.home });
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  }
  const issue = issuesOf(broken.state)[0];
  assert.match(issue.body, /merge-file failed: fixture/);
  assert.match(issue.body, /Your copy:/);
  assert.match(issue.body, /Shipped in this release:/);
  assert.match(issue.body, /```\nmine\n```/);
  assert.match(issue.body, /```\ntheirs\n```/);
  assert.equal(issue.body.includes("Write this file:"), false);
  assert.equal(issue.body.includes("The upgrade could not be built"), false);
});

test("a customized file with no recoverable base is unresolved with both sides", async () => {
  const { state, clone, home, example, same, shipped } = stage();
  writeFileSync(example, "only mine\n");
  writeFileSync(join(home, "flows", "example.jh"), "only shipped\n");
  writeRecord(shipped, { "flows/example.jh": hashText("gone base\n"), "flows/same.jh": hashFile(same) });
  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  const issue = issuesOf(state)[0];
  assert.match(issue.body, /could not be recovered/);
  assert.match(issue.body, /Your copy:/);
  assert.match(issue.body, /Shipped in this release:/);
  assert.match(issue.body, /only mine/);
  assert.match(issue.body, /only shipped/);
  assert.equal(issue.body.includes("Write this file:"), false);
});
