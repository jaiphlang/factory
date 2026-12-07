import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readUpgradeManifest } from "../core/upgrade.mjs";
import { REGISTRY_URL, checkNpmRelease, detectInstall, npmUpdate, registryVersion, updateCheckEnabled } from "./npm-update.mjs";

const manifest = (fields = {}) => readUpgradeManifest(JSON.stringify({
  version: "0.2.0",
  upgrades_from: "0.1.0",
  migrations: [],
  manual_steps: [],
  workflow_changes: [],
  breaking: false,
  ...fields,
}), { attested: true });

test("an npm install inside an unrelated repository stays npm", async () => {
  const root = mkdtempSync(join(tmpdir(), "jaiph-install-"));
  try {
    const pkg = join(root, "node_modules", "@jaiph", "factory");
    mkdirSync(pkg, { recursive: true });
    assert.equal(detectInstall(pkg), "npm");
    execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
    writeFileSync(join(root, ".gitignore"), "versions/\n");
    const inside = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: pkg, encoding: "utf8" }).trim();
    assert.equal(inside, "true", "the package is inside the other repository");
    assert.equal(detectInstall(pkg), "npm");

    const nvm = join(root, "versions", "node", "v20.0.0", "lib", "node_modules", "@jaiph", "factory");
    mkdirSync(nvm, { recursive: true });
    const ignored = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: nvm, encoding: "utf8" }).trim();
    assert.equal(ignored, "true", "a gitignored path is still inside the other repository");
    execFileSync("git", ["check-ignore", "--quiet", "versions/node/v20.0.0/lib/node_modules/@jaiph/factory"], { cwd: root, stdio: "ignore" });
    assert.equal(detectInstall(nvm), "npm");
    const told = await checkNpmRelease({
      home: nvm,
      current: "0.1.0",
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ "dist-tags": { latest: "0.2.0" } }) }),
    });
    assert.equal(told.instruction, "npm install -g @jaiph/factory@0.2.0");
    assert.equal(told.moved, false);

    execFileSync("git", ["init"], { cwd: pkg, stdio: "ignore" });
    assert.equal(detectInstall(pkg), "git", "a checkout under node_modules stays a checkout");
    const checkout = await checkNpmRelease({
      home: pkg,
      current: "0.1.0",
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ "dist-tags": { latest: "0.2.0" } }) }),
    });
    assert.equal(checkout.instruction, null);
    assert.equal(checkout.moved, false);

    const linkedCheckout = join(root, "checkout");
    mkdirSync(linkedCheckout);
    execFileSync("git", ["init"], { cwd: linkedCheckout, stdio: "ignore" });
    const linked = join(root, "lib", "node_modules", "@jaiph", "factory");
    mkdirSync(join(root, "lib", "node_modules", "@jaiph"), { recursive: true });
    symlinkSync(linkedCheckout, linked);
    assert.equal(detectInstall(linked), "git", "a checkout linked under node_modules stays a checkout");

    const nested = join(root, "packages", "factory");
    mkdirSync(nested, { recursive: true });
    assert.equal(detectInstall(nested), "git", "a directory inside the checkout is that checkout");
    assert.equal(detectInstall(join(root, "elsewhere")), "other");
    assert.equal(detectInstall(""), "other");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an npm install is told the npm command and a git checkout is told nothing", () => {
  const npm = npmUpdate({ install: "npm", current: "0.1.0", available: "0.2.0" });
  assert.equal(npm.instruction, "npm install -g @jaiph/factory@0.2.0");
  assert.equal(npm.moved, false);
  for (const install of ["git", "other"]) {
    const decision = npmUpdate({ install, current: "0.1.0", available: "0.2.0", manifest: manifest() });
    assert.equal(decision.instruction, null, install);
    assert.equal(decision.moved, false, install);
  }
  assert.equal(npmUpdate({ install: "npm", current: "0.2.0", available: "0.2.0" }).instruction, null);
  assert.equal(npmUpdate({ install: "npm", current: "0.2.0", available: "0.2.0;touch x" }).instruction, null);
  assert.equal(npmUpdate({ install: "npm", current: "0.1.0", available: "0.2.0-rc.1" }).instruction, null, "a stable install is not sent a prerelease");
  assert.equal(npmUpdate({ install: "npm", current: "0.2.0-rc.1", available: "0.2.0-rc.2" }).instruction, "npm install -g @jaiph/factory@0.2.0-rc.2");
});

test("the manifest refuses a factory that is too old and never moves one", () => {
  const tooOld = npmUpdate({ install: "npm", current: "0.1.0", available: "0.3.0", manifest: manifest({ version: "0.3.0", upgrades_from: "0.2.0" }) });
  assert.equal(tooOld.instruction, null);
  assert.equal(tooOld.moved, false);
  assert.match(tooOld.reason, /older than 0\.2\.0/);
  const breaking = npmUpdate({ install: "npm", current: "0.2.0", available: "0.3.0", manifest: manifest({ version: "0.3.0", breaking: true }) });
  assert.equal(breaking.instruction, "npm install -g @jaiph/factory@0.3.0");
  assert.equal(breaking.moved, false);
  assert.equal(breaking.automatic, false);
  assert.equal(npmUpdate({ install: "npm", current: "0.2.0", available: "0.3.0", manifest: { breaking: false } }).instruction, null);
});

test("the registry version is latest for a stable install and next for a prerelease", () => {
  const tags = { "dist-tags": { latest: "0.2.0", next: "0.3.0-rc.10" } };
  assert.equal(registryVersion(tags, "0.1.0"), "0.2.0");
  assert.equal(registryVersion(tags, "0.2.0"), null);
  assert.equal(registryVersion({ "dist-tags": { latest: "0.1.0", next: "0.2.0-rc.1" } }, "0.1.0"), null);
  assert.equal(registryVersion(tags, "0.3.0-rc.2"), "0.3.0-rc.10");
  assert.equal(registryVersion(tags, "0.3.0-rc.10"), null);
  assert.equal(registryVersion({ "dist-tags": { latest: "0.2.0", next: "0.2.0-rc.2" } }, "0.2.0-rc.1"), "0.2.0");
});

test("update_check false makes no request, and a request sends no user data", async () => {
  let calls = 0;
  const fetch = () => { calls += 1; throw new Error("should not be called"); };
  const off = await checkNpmRelease({ updateCheck: false, install: "npm", current: "0.1.0", fetch });
  assert.equal(off.requested, false);
  assert.equal(off.instruction, null);
  assert.equal(calls, 0);
  const fileOff = await checkNpmRelease({ behaviour: { update_check: false }, install: "npm", current: "0.1.0", fetch });
  assert.equal(fileOff.requested, false);
  assert.equal(calls, 0);
  assert.equal(updateCheckEnabled({}), true);
  assert.equal(updateCheckEnabled({ update_check: false }), false);
  assert.equal(updateCheckEnabled({ update_check: "false" }), true);

  const seen = [];
  const on = await checkNpmRelease({
    behaviour: {},
    install: "git",
    current: "0.1.0",
    fetch: async (url, init) => {
      seen.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ "dist-tags": { latest: "0.2.0" } }) };
    },
  });
  assert.equal(on.requested, true);
  assert.equal(on.instruction, null, "a git checkout gets no npm command");
  assert.equal(on.moved, false);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, REGISTRY_URL);
  assert.equal(seen[0].url.includes("?"), false);
  assert.equal(seen[0].init.method, "GET");
  assert.equal(seen[0].init.body, undefined);
  const headers = new Headers(seen[0].init.headers);
  assert.deepEqual([...headers.keys()].sort(), ["accept", "user-agent"]);
  assert.equal(headers.get("user-agent"), "jaiph-factory/0.1.0");
  assert.equal(headers.get("accept"), "application/json");

  const told = await checkNpmRelease({
    install: "npm",
    current: "0.1.0",
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ "dist-tags": { latest: "0.2.0", next: "9.9.9-rc.1" } }) }),
  });
  assert.equal(told.instruction, "npm install -g @jaiph/factory@0.2.0");
  assert.equal(told.moved, false);

  const failed = await checkNpmRelease({ install: "npm", current: "0.1.0", fetch: async () => { throw new Error("offline"); } });
  assert.equal(failed.instruction, null);
  assert.equal(failed.requested, true);
  assert.match(failed.note, /offline/);
});

