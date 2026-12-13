// A release is trusted only when release.json carries a signature by a
// pinned key with both Ed25519 and ML-DSA-65, over its exact bytes, and its
// fields have the expected shape. Everything else is refused with a reason.

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { releaseKit } from "../../test/signed-release-kit.mjs";
import { fetchSignedRelease, generateReleaseKeys, openPrivateKey, parseManifest, pinKeys, readReleaseKeys, signManifest, upgradeText, verifySignedRelease } from "./signed-release.mjs";

test("a manifest signed with both algorithms by a pinned key verifies", () => {
  const kit = releaseKit();
  const { manifest, error } = verifySignedRelease(kit.manifest, kit.signature, { keys: kit.keys });
  assert.equal(error, undefined);
  assert.equal(manifest.version, "0.2.0");
  assert.equal(manifest.commit, "c".repeat(40));
  assert.equal(JSON.parse(upgradeText(manifest)).version, "0.2.0");
});

test("a changed byte, a missing algorithm, or another key is refused", () => {
  const kit = releaseKit();
  const changed = kit.manifest.replace("c".repeat(40), "e".repeat(40));
  assert.match(verifySignedRelease(changed, kit.signature, { keys: kit.keys }).error, /does not verify/);
  assert.match(verifySignedRelease(`${kit.manifest} `, kit.signature, { keys: kit.keys }).error, /does not verify/, "the bytes are signed, not the parsed object");

  const only = JSON.parse(kit.signature);
  delete only.signatures[0].ml_dsa_65;
  assert.match(verifySignedRelease(kit.manifest, JSON.stringify(only), { keys: kit.keys }).error, /does not verify/, "Ed25519 alone is not enough");
  const swapped = JSON.parse(kit.signature);
  swapped.signatures[0].ed25519 = JSON.parse(releaseKit().signature).signatures[0].ed25519;
  assert.match(verifySignedRelease(kit.manifest, JSON.stringify(swapped), { keys: kit.keys }).error, /does not verify/, "ML-DSA alone is not enough");

  const other = generateReleaseKeys("other");
  const foreign = signManifest(kit.manifest, "other", other.private);
  assert.match(verifySignedRelease(kit.manifest, foreign, { keys: kit.keys }).error, /not signed by a pinned release key/);
  const sameId = signManifest(kit.manifest, "test", other.private);
  assert.match(verifySignedRelease(kit.manifest, sameId, { keys: kit.keys }).error, /does not verify/, "a key id alone proves nothing");
  assert.match(verifySignedRelease(kit.manifest, kit.signature, { keys: new Map() }).error, /no release key pinned/);
  assert.match(verifySignedRelease(kit.manifest, "not json", { keys: kit.keys }).error, /not JSON/);
});

test("a second signature by a pinned key is enough while another is unknown", () => {
  const kit = releaseKit();
  const other = generateReleaseKeys("retired");
  const both = JSON.parse(signManifest(kit.manifest, "retired", other.private));
  both.signatures.push(...JSON.parse(kit.signature).signatures);
  assert.equal(verifySignedRelease(kit.manifest, JSON.stringify(both), { keys: kit.keys }).error, undefined);
});

test("the manifest's shape is checked field by field", () => {
  const base = JSON.parse(releaseKit().manifest);
  const bad = (change) => () => parseManifest(JSON.stringify(change(structuredClone(base))));
  assert.throws(bad((m) => ({ ...m, extra: 1 })), /set of fields/);
  assert.throws(bad((m) => ({ ...m, tag: "v9.9.9" })), /tag/);
  assert.throws(bad((m) => ({ ...m, commit: "abc" })), /commit/);
  assert.throws(bad((m) => { m.npm.name = "evil"; return m; }), /npm entry/);
  assert.throws(bad((m) => { m.npm.file = "../x.tgz"; return m; }), /npm entry/);
  assert.throws(bad((m) => { m.image.name = "docker.io/evil/image"; return m; }), /image entry/);
  assert.throws(bad((m) => { m.image.digest = "latest"; return m; }), /image entry/);
  assert.throws(bad((m) => { m.upgrade.extra = 1; return m; }), /upgrade entry/);
  assert.doesNotThrow(bad((m) => ({ ...m, upgrade: null })));
});

test("the pinned keys are read from release/keys.json; a broken entry pins nothing", () => {
  const made = generateReleaseKeys("2026-12");
  const dir = mkdtempSync(join(tmpdir(), "release-keys-"));
  writeFileSync(join(dir, "keys.json"), JSON.stringify({ keys: [made.keys, { id: "broken", ed25519: "AAAA", ml_dsa_65: "AAAA" }, { id: "bad id!" }] }));
  assert.deepEqual([...readReleaseKeys(join(dir, "keys.json")).keys()], ["2026-12"]);
  assert.equal(readReleaseKeys(join(dir, "missing.json")).size, 0);
  assert.deepEqual([...pinKeys([made.keys]).keys()], ["2026-12"]);
});

test("an entry whose fields hold keys of the wrong algorithm pins nothing, so one algorithm can never stand in for both", () => {
  const made = generateReleaseKeys("k");
  assert.equal(pinKeys([{ ...made.keys, ml_dsa_65: made.keys.ed25519 }]).size, 0);
  assert.equal(pinKeys([{ ...made.keys, ed25519: made.keys.ml_dsa_65 }]).size, 0);
  const kit = releaseKit();
  const proto = JSON.parse(kit.signature);
  for (const key of ["__proto__", "constructor", "toString"]) {
    proto.signatures[0].key = key;
    assert.match(verifySignedRelease(kit.manifest, JSON.stringify(proto), { keys: kit.keys }).error, /not signed by a pinned release key/, key);
  }
  assert.equal(pinKeys([{ ...made.keys, id: "__proto__" }]).get("__proto__") !== undefined, true, "an odd id is just an id in a Map");
});

test("private key files are sealed with scrypt and AES-GCM; a wrong passphrase opens nothing", () => {
  const made = generateReleaseKeys("sealed", "a long enough passphrase");
  const file = JSON.parse(made.private.ml_dsa_65);
  assert.equal(file.kdf, "scrypt");
  assert.equal(file.N, 2 ** 17);
  assert.equal(openPrivateKey(made.private.ed25519, "a long enough passphrase").asymmetricKeyType, "ed25519");
  assert.throws(() => openPrivateKey(made.private.ed25519, "wrong passphrase!!"), /wrong passphrase/);
  const kit = releaseKit();
  const signature = signManifest(kit.manifest, "sealed", made.private, "a long enough passphrase");
  assert.equal(verifySignedRelease(kit.manifest, signature, { keys: pinKeys([made.keys]) }).error, undefined);
});

test("the shipped release/keys.json is valid JSON with a keys list", async () => {
  const { readFileSync } = await import("node:fs");
  const file = JSON.parse(readFileSync(new URL("../../release/keys.json", import.meta.url), "utf8"));
  assert.ok(Array.isArray(file.keys));
});

test("a release is fetched from its GitHub assets and must be signed and for that version", async () => {
  const kit = releaseKit();
  const ok = await fetchSignedRelease("0.2.0", { fetch: kit.fetch, keys: kit.keys });
  assert.equal(ok.manifest.tag, "v0.2.0");
  assert.deepEqual(kit.asked, [
    "https://github.com/jaiphlang/factory/releases/download/v0.2.0/release.json",
    "https://github.com/jaiphlang/factory/releases/download/v0.2.0/release.json.sig",
  ]);
  const unsigned = releaseKit({ signed: false });
  assert.equal((await fetchSignedRelease("0.2.0", { fetch: unsigned.fetch, keys: unsigned.keys })).error, "Release v0.2.0 cannot be verified: it is not signed yet.");
  const old = await fetchSignedRelease("0.1.0", { fetch: kit.fetch, keys: kit.keys });
  assert.match(old.error, /release\.json could not be read \(HTTP 404\)/);
  const moved = releaseKit({ version: "0.2.1" });
  moved.files["https://github.com/jaiphlang/factory/releases/download/v0.2.0/release.json"] = moved.manifest;
  moved.files["https://github.com/jaiphlang/factory/releases/download/v0.2.0/release.json.sig"] = moved.signature;
  assert.match((await fetchSignedRelease("0.2.0", { fetch: moved.fetch, keys: moved.keys })).error, /is for 0\.2\.1/);
});
