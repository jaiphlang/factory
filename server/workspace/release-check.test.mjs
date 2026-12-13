// The release check with a stand-in GitHub, git and gh: a banner on a newer
// version only, no request when the check is off, no user data in the
// request, and Update on only for a verified manifest on a clean release.

import assert from "node:assert/strict";
import { test } from "node:test";

import { ReleaseWatch, installKind } from "./release-check.mjs";

const HOME = "/srv/factory";
const manifest = (fields = {}) => JSON.stringify({ version: "0.2.0", upgrades_from: "0.1.0", migrations: [], manual_steps: [], workflow_changes: [], breaking: false, ...fields });

// A git that answers for a checkout: detached at `tag`, a branch, or dirty.
function fakeGit({ tag = "v0.1.0", branch = "", dirty = false } = {}) {
  return (cwd, args) => {
    const line = args.join(" ");
    if (line === "rev-parse --is-inside-work-tree") return "true";
    if (line === "symbolic-ref --quiet HEAD") {
      if (branch) return `refs/heads/${branch}`;
      throw new Error("detached");
    }
    if (line === "tag --points-at HEAD") return tag;
    if (line === "rev-parse --show-toplevel") return HOME;
    if (line.startsWith("status --porcelain")) return dirty ? " M server/main.mjs" : "";
    if (line.startsWith("rev-parse HEAD")) return "abc\nHEAD";
    throw new Error(`unexpected git ${line}`);
  };
}

// GitHub: the latest release, upgrade.json, redirected the way GitHub does (302, then 200).
function stand({ latest = "v0.2.0", body = "- Faster.\n- Safer.", upgrade = manifest() } = {}) {
  const asked = [];
  const fetch = async (url, options = {}) => {
    asked.push({ url, options });
    const json = (value) => ({ status: 200, ok: true, headers: { get: () => null }, json: async () => value, text: async () => JSON.stringify(value) });
    if (url.startsWith("https://api.github.com/repos/jaiphlang/factory/releases/latest")) return json({ tag_name: latest, body, draft: false, prerelease: false });
    if (url === "https://objects.example.invalid/upgrade.json") return { status: 200, ok: true, headers: { get: () => null }, text: async () => upgrade };
    if (url.endsWith("/upgrade.json")) return { status: 302, ok: false, headers: { get: (name) => (name === "location" ? "https://objects.example.invalid/upgrade.json" : null) } };
    return { status: 404, ok: false, headers: { get: () => null } };
  };
  return { fetch, asked };
}

const gh = (outcome = "ok") => async (command, args) => {
  assert.equal(command, "gh");
  assert.deepEqual(args.slice(0, 2), ["attestation", "verify"]);
  if (outcome === "missing") return { status: null, error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) };
  return outcome === "ok" ? { status: 0 } : { status: 1, stderr: "no attestations matched\n" };
};

const watch = (options = {}) => new ReleaseWatch({ home: HOME, version: "0.1.0", supervised: true, git: fakeGit(), timers: false, ...options });

async function started(options = {}) {
  const w = watch(options);
  w.start();
  await w.busy;
  return w;
}

test("a newer release shows a banner with its changelog; the same or an older one shows none", async () => {
  const newer = await started({ ...stand(), run: gh() });
  const release = newer.snapshot();
  assert.equal(release.version, "0.2.0");
  assert.equal(release.notes, "- Faster.\n- Safer.");
  assert.equal(release.url, "https://github.com/jaiphlang/factory/releases/tag/v0.2.0");
  assert.equal((await started({ ...stand({ latest: "v0.1.0" }), run: gh() })).snapshot(), null);
  assert.equal((await started({ ...stand({ latest: "v0.0.9" }), run: gh() })).snapshot(), null);
});

test("update_check false sends no request, and the request holds no user data", async () => {
  const off = stand();
  const quiet = await started({ ...off, enabled: false, run: gh() });
  assert.deepEqual(off.asked, []);
  assert.equal(quiet.snapshot(), null);

  const on = stand();
  await started({ ...on, run: gh() });
  const [request] = on.asked;
  assert.equal(request.url, "https://api.github.com/repos/jaiphlang/factory/releases/latest");
  assert.deepEqual(Object.keys(request.options.headers).sort(), ["accept", "user-agent"]);
  assert.equal(request.options.headers["user-agent"], "jaiph-factory/0.1.0");
  for (const { url, options } of on.asked) {
    assert.doesNotMatch(`${url} ${JSON.stringify(options.headers)}`, /srv|factory\.json|token|ghp_|Bearer|authorization/i);
    assert.equal(options.body, undefined);
  }
});

test("a failed check is a log line and no banner", async () => {
  const log = [];
  const w = await started({ fetch: async () => { throw new Error("getaddrinfo ENOTFOUND api.github.com"); }, log: (line) => log.push(line), run: gh() });
  assert.equal(w.snapshot(), null);
  assert.match(log[0], /release check: could not read the latest release \(getaddrinfo ENOTFOUND/);
});

test("a manifest that verifies enables Update", async () => {
  const w = await started({ ...stand(), run: gh("ok") });
  const release = w.snapshot();
  assert.equal(release.can_update, true);
  assert.equal(release.blocker, null);
  assert.equal(w.target(), "v0.2.0");
});

test("a manifest that cannot be verified keeps the banner and changelog and turns Update off with a reason", async () => {
  for (const [outcome, reason] of [["fail", /attestation did not verify/], ["missing", /gh is not installed/]]) {
    const w = await started({ ...stand(), run: gh(outcome) });
    const release = w.snapshot();
    assert.equal(release.notes, "- Faster.\n- Safer.");
    assert.equal(release.can_update, false);
    assert.match(release.blocker, /The update cannot be verified: /);
    assert.match(release.blocker, reason);
    assert.equal(w.target(), null);
  }
  const offline = stand();
  const w = await started({ fetch: async (url, options) => (url.endsWith("/upgrade.json") ? { status: 404, ok: false, headers: { get: () => null } } : offline.fetch(url, options)), run: gh() });
  assert.match(w.snapshot().blocker, /no readable upgrade\.json \(HTTP 404\)/);
});

test("a missing, unreadable or mismatched upgrade.json turns Update off", async () => {
  assert.match((await started({ ...stand({ upgrade: "" }), run: gh() })).snapshot().blocker, /no upgrade\.json/);
  assert.match((await started({ ...stand({ upgrade: "{" }), run: gh() })).snapshot().blocker, /upgrade\.json/);
  assert.match((await started({ ...stand({ upgrade: manifest({ version: "0.3.0" }) }), run: gh() })).snapshot().blocker, /is for 0\.3\.0, not 0\.2\.0/);
});

test("a factory older than upgrades_from is refused with refuseUpgradeFrom", async () => {
  const w = await started({ ...stand({ upgrade: manifest({ upgrades_from: "0.1.5" }) }), run: gh() });
  assert.equal(w.snapshot().can_update, false);
  assert.match(w.snapshot().blocker, /This factory is 0\.1\.0, which is older than 0\.1\.5/);
});

test("only a supervised, clean release install can update; the others get the notice", async () => {
  const cases = [
    [{ git: fakeGit({ branch: "main", tag: "" }) }, "development", /follows a branch/],
    [{ git: fakeGit({ dirty: true }) }, "dirty", /local changes/],
    [{ supervised: false }, "release", /jaiph-factory start/],
  ];
  for (const [options, kind, reason] of cases) {
    const s = stand();
    const w = await started({ ...s, ...options, run: gh() });
    const release = w.snapshot();
    assert.equal(release.install, kind);
    assert.equal(release.can_update, false);
    assert.match(release.blocker, reason);
    assert.equal(release.notes.length > 0, true, "the notice and changelog stay");
    assert.equal(s.asked.some(({ url }) => url.endsWith("/upgrade.json")), false, "no manifest is fetched for an install that cannot update");
  }
  assert.deepEqual(installKind(HOME, fakeGit()), { kind: "release", tag: "v0.1.0" });
  assert.equal(installKind(HOME, fakeGit({ tag: "v0.1.0\nv0.1.1" })).kind, "development", "two release tags is not a release install");
});

test("a global npm install the factory's user can write can update; one it cannot gets the reason", async () => {
  const home = "/home/factory/.local/lib/node_modules/@jaiph/factory";
  const notGit = () => { throw new Error("not a git repository"); };
  const s = stand();
  const w = await started({ ...s, home, git: notGit, npmBlocker: () => null, run: gh() });
  assert.equal(w.snapshot().install, "npm");
  assert.equal(w.snapshot().can_update, true);
  assert.equal(s.asked.some(({ url }) => url.endsWith("/upgrade.json")), true, "the manifest is verified for npm too");
  const locked = await started({ ...stand(), home, git: notGit, npmBlocker: () => "This install is in /usr, which the factory's user cannot write.", run: gh() });
  assert.equal(locked.snapshot().can_update, false);
  assert.match(locked.snapshot().blocker, /cannot write/);
});

test("when the checkout moves onto a release, the install is read again and the manifest verified", async () => {
  let checkout = { branch: "main", tag: "" };
  const git = (cwd, args) => fakeGit(checkout)(cwd, args);
  const w = await started({ ...stand(), git, run: gh() });
  assert.equal(w.snapshot().install, "development");
  assert.equal(w.snapshot().can_update, false);
  checkout = { tag: "v0.1.0" };
  await w.reload();
  assert.equal(w.snapshot().install, "release");
  assert.equal(w.snapshot().can_update, true);
});

test("the status reads memory only: no git and no request after the check", async () => {
  let calls = 0;
  const s = stand();
  const w = await started({ ...s, git: (cwd, args) => { calls += 1; return fakeGit()(cwd, args); }, run: gh() });
  const [git, requests] = [calls, s.asked.length];
  w.snapshot();
  w.target();
  assert.equal(calls, git);
  assert.equal(s.asked.length, requests);
});
