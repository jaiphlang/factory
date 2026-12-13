import assert from "node:assert/strict";
import { test } from "node:test";

import { fetchReleasedWorkerImage, parseWorkerImage, prefetchReleasedImage, publishDecision, pullReleasedImage, releaseAssetUrl, releaseNotes, verifyAttestation } from "./release.mjs";

const DIGEST = `sha256:${"a".repeat(64)}`;
const asset = (fields = {}) => JSON.stringify({ version: "0.1.0", image: "ghcr.io/jaiphlang/factory-worker", digest: DIGEST, inputs: "0123456789abcdef", ...fields });

test("worker-image.json gives the image pinned by digest", () => {
  const image = parseWorkerImage(asset(), "0.1.0");
  assert.equal(image.reference, `ghcr.io/jaiphlang/factory-worker@${DIGEST}`);
  assert.equal(image.inputs, "0123456789abcdef");
});

test("worker-image.json is refused field by field, with the reason", () => {
  assert.throws(() => parseWorkerImage("not json", "0.1.0"), /not JSON/);
  assert.throws(() => parseWorkerImage(asset({ digest: "sha256:abc" }), "0.1.0"), /"digest"/);
  assert.throws(() => parseWorkerImage(asset({ image: "-v/etc:/x" }), "0.1.0"), /outside/);
  assert.throws(() => parseWorkerImage(asset({ image: "ghcr.io/jaiphlang/factory-worker:latest" }), "0.1.0"), /with a tag, not only by digest/);
  assert.throws(() => parseWorkerImage(asset({ image: "ghcr.io/jaiphlang/factory-worker@sha256:" + "b".repeat(64) }), "0.1.0"), /with a tag, not only by digest/);
  assert.throws(() => parseWorkerImage(asset({ image: "docker.io/jaiphlang/factory-worker" }), "0.1.0"), /outside ghcr\.io\/jaiphlang\//);
  assert.throws(() => parseWorkerImage(asset({ image: "ghcr.io/jaiphlang-evil/factory-worker" }), "0.1.0"), /outside ghcr\.io\/jaiphlang\//);
  assert.throws(() => parseWorkerImage(asset({ image: "ghcr.io/jaiphlang/../evil/x" }), "0.1.0"), /"image"/);
  assert.throws(() => parseWorkerImage(asset({ inputs: undefined }), "0.1.0"), /"inputs"/);
  assert.throws(() => parseWorkerImage(asset({ version: "0.0.9" }), "0.1.0"), /for 0\.0\.9, not 0\.1\.0/);
});

test("the released image is read from the release's asset URL, and a failure is one reason", async () => {
  const asked = [];
  const ok = await fetchReleasedWorkerImage("0.1.0", { fetch: async (url) => { asked.push(url); return { ok: true, text: async () => asset() }; } });
  assert.deepEqual(asked, [releaseAssetUrl("0.1.0", "worker-image.json")]);
  assert.equal(asked[0], "https://github.com/jaiphlang/factory/releases/download/v0.1.0/worker-image.json");
  assert.equal(ok.digest, DIGEST);
  const missing = await fetchReleasedWorkerImage("0.1.0", { fetch: async () => ({ ok: false, status: 404 }) });
  assert.match(missing.error, /no worker-image\.json \(HTTP 404\)/);
  const offline = await fetchReleasedWorkerImage("0.1.0", { fetch: async () => { throw new Error("getaddrinfo ENOTFOUND"); } });
  assert.match(offline.error, /could not read worker-image\.json of release v0\.1\.0: getaddrinfo ENOTFOUND/);
});

test("release notes are the version's section of the changelog", () => {
  const changelog = "# Changelog\n\nIntro.\n\n## [0.2.0] - 2027-01-02\n\n- Two.\n\n## 0.1.0\n\n- One.\n- Also one.\n\n## 0.0.1\n\n- Old.\n";
  assert.equal(releaseNotes(changelog, "0.2.0"), "- Two.\n");
  assert.equal(releaseNotes(changelog, "0.1.0"), "- One.\n- Also one.\n");
  assert.equal(releaseNotes(changelog, "0.0.1"), "- Old.\n");
  assert.throws(() => releaseNotes(changelog, "0.1"), /no section for 0\.1$/);
  assert.throws(() => releaseNotes("## 1.0.0\n\n## 0.9.0\n- x\n", "1.0.0"), /section of CHANGELOG\.md is empty/);
});

// pullReleasedImage with a stand-in release and stand-in gh and docker.
// `verify` is what `gh attestation verify` does: "ok", "fail" or "missing".
async function pull({ pin = asset(), status = 200, verify = "ok", label = "0123456789abcdef" } = {}) {
  const calls = [];
  const log = [];
  const run = (command, args) => {
    calls.push([command, ...args].join(" "));
    if (command === "gh") {
      if (verify === "missing") return { status: null, error: Object.assign(new Error("spawnSync gh ENOENT"), { code: "ENOENT" }) };
      return verify === "ok" ? { status: 0 } : { status: 1, stderr: "Error: verifying with issuer \"sigstore.dev\"\nno attestations matched the policy\n" };
    }
    if (args[0] === "image") return { status: 0, stdout: `${label}\n` };
    return { status: 0 };
  };
  const fetch = async () => ({ ok: status === 200, status, text: async () => pin });
  const used = await pullReleasedImage({ image: "jaiph-factory/worker:latest", want: "0123456789abcdef", version: "0.1.0", fetch, run, log: (line) => log.push(line) });
  return { used, calls, log };
}

test("a valid, attested pin is verified before it is pulled, then tagged", async () => {
  const { used, calls, log } = await pull();
  const reference = `ghcr.io/jaiphlang/factory-worker@${DIGEST}`;
  assert.equal(used, true);
  assert.deepEqual(calls, [
    `gh attestation verify oci://${reference} --repo jaiphlang/factory --cert-identity https://github.com/jaiphlang/factory/.github/workflows/release.yml@refs/tags/v0.1.0`,
    `docker pull ${reference}`,
    `docker image inspect --format {{index .Config.Labels "jaiph-factory.inputs"}} ${reference}`,
    `docker tag ${reference} jaiph-factory/worker:latest`,
  ]);
  assert.match(log.join("\n"), /pulling the attested worker image of release v0\.1\.0/);
});

test("an unverified pin is refused in one sentence and nothing is pulled", async () => {
  for (const [verify, reason] of [["fail", /attestation did not verify \(no attestations matched the policy\)$/], ["missing", /gh is not installed/]]) {
    const { used, calls, log } = await pull({ verify });
    assert.equal(used, false);
    assert.ok(calls.every((call) => !call.startsWith("docker")), calls.join("\n"));
    assert.equal(log.length, 1);
    assert.match(log[0], /^jaiph-factory: not using the worker image of release v0\.1\.0: /);
    assert.match(log[0], reason);
  }
});

test("a pin outside ghcr.io/jaiphlang/ or by tag is refused before anything runs", async () => {
  for (const [image, reason] of [["docker.io/attacker/worker", /outside ghcr\.io\/jaiphlang\//], ["ghcr.io/jaiphlang/factory-worker:0.1.0", /with a tag/]]) {
    const { used, calls, log } = await pull({ pin: asset({ image }) });
    assert.equal(used, false);
    assert.deepEqual(calls, []);
    assert.match(log[0], reason);
  }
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

test("a missing pin, another Dockerfile or a relabelled image leaves the build to the caller", async () => {
  const missing = await pull({ status: 404 });
  assert.equal(missing.used, false);
  assert.deepEqual(missing.calls, []);
  assert.match(missing.log[0], /no worker-image\.json \(HTTP 404\)/);
  const other = await pull({ pin: asset({ inputs: "fedcba9876543210" }) });
  assert.equal(other.used, false);
  assert.deepEqual(other.calls, []);
  const relabelled = await pull({ label: "fedcba9876543210" });
  assert.equal(relabelled.used, false);
  assert.ok(relabelled.calls.every((call) => !call.startsWith("docker tag")));
});

test("the pin is read through GitHub's 302 to the file, and a 404 is no pin", async () => {
  const hops = [];
  const fetch = async (url, options) => {
    hops.push([url, options.redirect]);
    if (url.startsWith("https://github.com/")) return { status: 302, ok: false, headers: { get: (name) => (name === "location" ? "https://objects.example.invalid/pin" : null) } };
    return { status: 200, ok: true, headers: { get: () => null }, text: async () => asset() };
  };
  const pin = await fetchReleasedWorkerImage("0.1.0", { fetch });
  assert.equal(pin.digest, DIGEST);
  assert.deepEqual(hops.map(([url]) => url), [releaseAssetUrl("0.1.0", "worker-image.json"), "https://objects.example.invalid/pin"]);
  const none = await prefetchReleasedImage({ version: "0.1.0", fetch: async () => ({ status: 404, ok: false, headers: { get: () => null } }), run: async () => assert.fail("nothing is run") });
  assert.deepEqual(none, { pin: false, pulled: false });
  const loop = await fetchReleasedWorkerImage("0.1.0", { fetch: async () => ({ status: 302, ok: false, headers: { get: () => "http://insecure.example.invalid/x" } }) });
  assert.match(loop.error, /a redirect left https/);
});

test("the attestations are read from GitHub's public API, so gh needs no login; a failed read leaves the lookup to gh", async () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const subject = `oci://ghcr.io/jaiphlang/factory-worker@${digest}`;
  const asked = [];
  let bundle = "";
  const run = async (command, args) => {
    const at = args.indexOf("--bundle");
    bundle = at === -1 ? "" : (await import("node:fs")).readFileSync(args[at + 1], "utf8");
    return { status: 0 };
  };
  const fetch = async (url) => {
    asked.push(url);
    return { ok: true, status: 200, json: async () => ({ attestations: [{ bundle: { one: 1 } }, { bundle: { two: 2 } }] }) };
  };
  assert.equal(await verifyAttestation({ subject, version: "0.1.2", run, fetch }), null);
  assert.deepEqual(asked, [`https://api.github.com/repos/jaiphlang/factory/attestations/${digest}`]);
  assert.equal(bundle, '{"one":1}\n{"two":2}\n');
  assert.equal(await verifyAttestation({ subject, version: "0.1.2", run, fetch: async () => ({ ok: false, status: 403 }) }), null);
  assert.equal(bundle, "", "gh looks the attestation up itself");
});
