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

function bytes(paths) {
  return paths.map((path) => readFileSync(path));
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
  assert.match(issue.body, /\.jaiph\/factory\/flows\/example\.jh/);
  assert.match(issue.body, /-old line/);
  assert.match(issue.body, /\+new line/);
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
  const before = bytes([example, same, shipped, join(home, "flows", "example.jh")]);
  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  assert.deepEqual(bytes([example, same, shipped, join(home, "flows", "example.jh")]), before);
  const issue = new Store(join(state, "ledger")).listIssues()[0];
  const lines = issue.body.split("\n");
  assert.equal(lines.filter((line) => line === "--- kept minus").length, 1);
  assert.equal(lines.filter((line) => line === "+++ kept plus").length, 1);
  assert.equal(lines.filter((line) => line.startsWith("--- a/")).length, 1);
  assert.equal(lines.filter((line) => line.startsWith("+++ b/")).length, 1);
  assert.equal(issue.body.includes(clone), false);
  assert.equal(issue.body.includes(home), false);
  assert.equal(issue.body.includes("same.jh"), false);
  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  assert.equal(new Store(join(state, "ledger")).listIssues().length, 1);
});

test("a diff larger than 1MB is filed, and a diff that cannot be built does not refuse to start", async () => {
  const { state, clone, home, example, same, shipped } = stage();
  const count = 20000;
  const oldText = Array.from({ length: count }, (_, i) => `old ${String(i).padStart(5, "0")} ${"x".repeat(50)}`).join("\n") + "\n";
  const newText = Array.from({ length: count }, (_, i) => `new ${String(i).padStart(5, "0")} ${"y".repeat(50)}`).join("\n") + "\n";
  writeFileSync(example, oldText);
  writeFileSync(join(home, "flows", "example.jh"), newText);
  const before = bytes([example, same, shipped]);
  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  assert.deepEqual(bytes([example, same, shipped]), before);
  const issue = new Store(join(state, "ledger")).listIssues()[0];
  assert.match(issue.body, /diff --git a\/\.jaiph\/factory\/flows\/example\.jh/);
  assert.match(issue.body, /-old 00000/);
  assert.match(issue.body, /truncated/);
  assert.equal(issue.body.includes("could not diff"), false);
  assert.equal(issue.body.includes(clone), false);
  await openLedger({ stateDir: state, factoryVersion: "0.1.0", cloneDir: clone, home });
  assert.equal(new Store(join(state, "ledger")).listIssues().length, 1);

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
  assert.match(filed[0].body, /The diff could not be built/);
  assert.match(filed[0].body, /could not diff \.jaiph\/factory\/flows\/example\.jh: diff failed: fixture/);
  assert.equal(filed[0].body.includes("diff --git"), false);
  assert.equal(filed[0].body.includes("match the diff"), false);
  assert.equal(filed[0].body.includes(broken.clone), false);
  assert.equal(filed[0].body.includes(broken.home), false);
  await openLedger({ stateDir: broken.state, factoryVersion: "0.1.0", cloneDir: broken.clone, home: broken.home });
  await up({ store, cloneDir: broken.clone, home: broken.home, factoryJson: "", factoryVersion: "0.1.0" });
  assert.equal(store.listIssues().length, 1, "a repeat start does not open another issue");
  assert.deepEqual(bytes([broken.example, broken.same, broken.shipped]), intact);
});
