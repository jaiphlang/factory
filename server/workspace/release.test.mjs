import assert from "node:assert/strict";
import { test } from "node:test";

import { releaseKit } from "../../test/signed-release-kit.mjs";
import { getFollowing, prefetchReleasedImage, publishDecision, pullReleasedImage, releaseNotes, releasedWorkerImage } from "./release.mjs";

const DIGEST = `sha256:${"d".repeat(64)}`;
const REFERENCE = `ghcr.io/jaiphlang/factory-worker@${DIGEST}`;

test("the worker image of a release comes from its signed manifest, pinned by digest", async () => {
  const kit = releaseKit();
  assert.deepEqual(await releasedWorkerImage("0.2.0", { fetch: kit.fetch, keys: kit.keys }), { reference: REFERENCE, inputs: "0123456789abcdef" });
  const unsigned = releaseKit({ signed: false });
  assert.match((await releasedWorkerImage("0.2.0", { fetch: unsigned.fetch, keys: unsigned.keys })).error, /not signed yet/);
  const other = releaseKit();
  assert.match((await releasedWorkerImage("0.2.0", { fetch: kit.fetch, keys: other.keys })).error, /does not verify/, "a signature by a key this factory does not pin is refused");
});

test("release notes are the version's section of the changelog", () => {
  const changelog = "# Changelog\n\nIntro.\n\n## [0.2.0] - 2027-01-02\n\n- Two.\n\n## 0.1.0\n\n- One.\n- Also one.\n\n## 0.0.1\n\n- Old.\n";
  assert.equal(releaseNotes(changelog, "0.2.0"), "- Two.\n");
  assert.equal(releaseNotes(changelog, "0.1.0"), "- One.\n- Also one.\n");
  assert.equal(releaseNotes(changelog, "0.0.1"), "- Old.\n");
  assert.throws(() => releaseNotes(changelog, "0.1"), /no section for 0\.1$/);
  assert.throws(() => releaseNotes("## 1.0.0\n\n## 0.9.0\n- x\n", "1.0.0"), /section of CHANGELOG\.md is empty/);
});

// pullReleasedImage with a stand-in release and a stand-in docker.
async function pull({ kit = releaseKit(), keys = kit.keys, label = "0123456789abcdef", want = "0123456789abcdef" } = {}) {
  const calls = [];
  const log = [];
  const run = (command, args) => {
    calls.push([command, ...args].join(" "));
    if (args[0] === "image") return { status: 0, stdout: `${label}\n` };
    return { status: 0 };
  };
  const used = await pullReleasedImage({ image: "jaiph-factory/worker:latest", want, version: "0.2.0", fetch: kit.fetch, keys, run, log: (line) => log.push(line) });
  return { used, calls, log };
}

test("a signed release's image is pulled by digest, checked, then tagged", async () => {
  const { used, calls, log } = await pull();
  assert.equal(used, true);
  assert.deepEqual(calls, [
    `docker pull ${REFERENCE}`,
    `docker image inspect --format {{index .Config.Labels "jaiph-factory.inputs"}} ${REFERENCE}`,
    `docker tag ${REFERENCE} jaiph-factory/worker:latest`,
  ]);
  assert.match(log.join("\n"), /pulling the signed worker image of release v0\.2\.0/);
});

test("an unsigned release, another Dockerfile or a relabelled image leaves the build to the caller", async () => {
  const unsigned = await pull({ kit: releaseKit({ signed: false }) });
  assert.equal(unsigned.used, false);
  assert.deepEqual(unsigned.calls, []);
  assert.match(unsigned.log[0], /^jaiph-factory: not using the worker image of release v0\.2\.0: Release v0\.2\.0 cannot be verified: it is not signed yet\.$/);
  const other = await pull({ want: "fedcba9876543210" });
  assert.equal(other.used, false);
  assert.deepEqual(other.calls, []);
  assert.match(other.log[0], /another docker\/Dockerfile/);
  const relabelled = await pull({ label: "fedcba9876543210" });
  assert.equal(relabelled.used, false);
  assert.ok(relabelled.calls.every((call) => !call.startsWith("docker tag")));
});

test("the launcher's prefetch pulls only a signed image, and a miss is a note", async () => {
  const kit = releaseKit();
  const runs = [];
  const pulled = await prefetchReleasedImage({ version: "0.2.0", fetch: kit.fetch, keys: kit.keys, run: async (command, args) => { runs.push([command, ...args].join(" ")); return { status: 0 }; } });
  assert.deepEqual(pulled, { pulled: true, reference: REFERENCE });
  assert.deepEqual(runs, [`docker pull ${REFERENCE}`]);
  const none = await prefetchReleasedImage({ version: "0.1.0", fetch: kit.fetch, keys: kit.keys, run: async () => assert.fail("nothing is run") });
  assert.equal(none.pulled, false);
  assert.match(none.note, /release\.json could not be read \(HTTP 404\)/);
});

test("a release file is read through GitHub's 302, and a redirect off https is refused", async () => {
  const hops = [];
  const fetch = async (url, options) => {
    hops.push([url, options.redirect]);
    if (url.startsWith("https://github.com/")) return { status: 302, ok: false, headers: { get: (name) => (name === "location" ? "https://objects.example.invalid/file" : null) } };
    return { status: 200, ok: true, headers: { get: () => null } };
  };
  const answer = await getFollowing("https://github.com/jaiphlang/factory/releases/download/v0.2.0/release.json", { fetch });
  assert.equal(answer.status, 200);
  assert.deepEqual(hops, [["https://github.com/jaiphlang/factory/releases/download/v0.2.0/release.json", "manual"], ["https://objects.example.invalid/file", "manual"]]);
  await assert.rejects(getFollowing("https://github.com/x", { fetch: async () => ({ status: 302, ok: false, headers: { get: () => "http://insecure.example.invalid/x" } }) }), /a redirect left https/);
});

test("the publish gate allows a matching tag only when CI passed and the attestation is present", () => {
  assert.deepEqual(publishDecision({ tag: "v0.2.0", version: "0.2.0", ciPassed: true, attested: true }), { publish: true, tag: "latest", args: ["--tag", "latest"] });
  assert.deepEqual(publishDecision({ tag: "v0.2.0-rc.1", version: "0.2.0-rc.1", ciPassed: true, attested: true }), { publish: true, tag: "next", args: ["--tag", "next"] });
  const mismatch = publishDecision({ tag: "v9.9.9", version: "0.1.0", ciPassed: true, attested: true });
  assert.equal(mismatch.publish, false);
  assert.match(mismatch.reason, /the tag v9\.9\.9 is not v0\.1\.0/);
  const ci = publishDecision({ tag: "v0.1.0", version: "0.1.0", ciPassed: false, attested: true });
  assert.equal(ci.publish, false);
  assert.match(ci.reason, /CI did not pass on this commit/);
  const attestation = publishDecision({ tag: "v0.1.0", version: "0.1.0", ciPassed: true, attested: false });
  assert.equal(attestation.publish, false);
  assert.match(attestation.reason, /attestation is not present/);
  const all = publishDecision({ tag: "v0.0.1", version: "0.1.0", ciPassed: "pass", attested: "present" });
  assert.equal(all.publish, false);
  assert.match(all.reason, /not v0\.1\.0/);
  assert.match(all.reason, /CI did not pass/);
  assert.match(all.reason, /attestation is not present/);
  assert.equal(publishDecision({ tag: "v0.2.0", version: "0.2.0-rc.1", ciPassed: true, attested: true }).publish, false);
});
