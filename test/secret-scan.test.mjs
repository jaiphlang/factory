// The scan must fail on a secret outside the allowlist. Runs the committed
// config against a throwaway repository with the same command the workflow
// uses. Needs gitleaks (GITLEAKS_BIN, or on PATH); skipped when absent. The
// secret-scan workflow installs the pinned binary and runs this file.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bin = process.env.GITLEAKS_BIN || "gitleaks";
const available = spawnSync(bin, ["version"]).status === 0;

const git = (cwd, ...args) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
};
const scan = (cwd) =>
  spawnSync(bin, ["git", "--config", join(root, ".gitleaks.toml"), "--redact", '--log-opts=--all', "--no-banner", cwd], { encoding: "utf8" });

test("scan fails on a secret outside the allowlist and passes on the allowed fixture", { skip: !available }, () => {
  const dir = mkdtempSync(join(tmpdir(), "scan-fixture-"));
  try {
    git(dir, "init", "-q");
    mkdirSync(join(dir, "server/core"), { recursive: true });
    writeFileSync(join(dir, "server/core/redact.test.mjs"), 'const t = "ghp_0123456789abcdefABCDEF";\n');
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "allowed fixture");
    assert.equal(scan(dir).status, 0, "allowlisted fixture must pass");

    // Assembled at runtime so this file itself holds no secret-shaped literal.
    const fake = "AKIA" + "QYLPMN5HHHFPZAM2";
    writeFileSync(join(dir, "config.js"), `const awsKey = "${fake}";\n`);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "leak");
    assert.equal(scan(dir).status, 1, "a secret outside the allowlist must fail the scan");

    // Still found after the file is deleted: the scan covers history.
    git(dir, "rm", "-q", "config.js");
    git(dir, "commit", "-q", "-m", "remove");
    assert.equal(scan(dir).status, 1, "a secret in history must fail the scan");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a real key beside an allowed placeholder, in a file the allowlist names, still fails the scan", { skip: !available }, () => {
  const dir = mkdtempSync(join(tmpdir(), "scan-fixture-"));
  try {
    git(dir, "init", "-q");
    mkdirSync(join(dir, "server/core"), { recursive: true });
    writeFileSync(join(dir, "server/core/ship-env.test.mjs"), 'const SECRET = "ship-secret-9f3a2c1b";\n');
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "allowed fixture");
    assert.equal(scan(dir).status, 0, "the placeholder must pass");

    // Assembled at runtime so this file itself holds no secret-shaped literal.
    const fake = "ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z5A";
    writeFileSync(join(dir, "server/core/ship-env.test.mjs"), `const SECRET = "ship-secret-9f3a2c1b";\nconst T = "${fake}";\n`);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "leak in an allowlisted file");
    assert.equal(scan(dir).status, 1, "an allowlisted path must not hide other secrets in the file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
