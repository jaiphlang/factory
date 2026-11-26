import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Store } from "../ledger/index.mjs";
import { fileFinding } from "./audits.mjs";

function factory() {
  return { store: new Store(mkdtempSync(join(tmpdir(), "audit-"))) };
}

test("filing an audit finding maps its severity onto priority and stores none", () => {
  const f = factory();
  const cases = [
    ["info", "low"], ["low", "low"], ["medium", "medium"], ["high", "high"], ["critical", "high"],
  ];
  for (const [severity, priority] of cases) {
    assert.equal(fileFinding(f, { title: severity, body: "x", fingerprint: `fp-${severity}`, severity }, "security", "r1"), true);
    const issue = f.store.listIssues().find((item) => item.fingerprint === `fp-${severity}`);
    assert.equal(issue.priority, priority, severity);
    assert.equal("severity" in issue, false, severity);
  }
});
