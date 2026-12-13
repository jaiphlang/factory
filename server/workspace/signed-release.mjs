// The signed release manifest: the one check every update path makes.
//
// A release publishes release.json, written by CI, and release.json.sig,
// signed afterwards by the maintainer on their own machine (bin/release
// sign). The manifest names everything a factory installs from the release:
// the commit the tag must peel to, the npm tarball by sha512, and the worker
// image by digest, plus what the update needs (the upgrade fields). A factory
// trusts a release only when release.json carries a valid signature by a key
// pinned in release/keys.json of the factory that is running, made with
// BOTH algorithms: Ed25519 and ML-DSA-65 (FIPS 204), so it holds if either
// one is ever broken. Everything is node:crypto; no tool is run.
// See docs/releases.md and docs/updating.md.

import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, scryptSync, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { RELEASE_REPOSITORY, getFollowing, releaseAssetUrl } from "./release-http.mjs";

export const MANIFEST_ASSET = "release.json";
export const SIGNATURE_ASSET = "release.json.sig";
export const KEYS_FILE = "release/keys.json";
export const PACKAGE_NAME = "@jaiph/factory";
const HOME = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MAX_BYTES = 65_536;
const ALGORITHMS = { ed25519: "ed25519", ml_dsa_65: "ml-dsa-65" };

const VERSION = /^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})(?:-[0-9A-Za-z.-]{1,40})?$/;
const SHAPES = {
  commit: /^[0-9a-f]{40}$/,
  sha512: /^[0-9a-f]{128}$/,
  image: /^ghcr\.io\/jaiphlang(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/,
  digest: /^sha256:[0-9a-f]{64}$/,
  inputs: /^[0-9a-f]{16}$/,
  key: /^[A-Za-z0-9._-]{1,64}$/,
};

export class ReleaseSignatureError extends Error {}

// Whether this Node can check an ML-DSA signature (OpenSSL 3.5, Node 24).
export function postQuantumAvailable() {
  try {
    generateKeyPairSync("ml-dsa-65");
    return true;
  } catch {
    return false;
  }
}

// The pinned public keys: a Map of id → { ed25519, ml_dsa_65 } KeyObjects.
// A file that cannot be read or holds no key gives an empty Map: nothing is
// trusted.
export function readReleaseKeys(file = join(HOME, KEYS_FILE)) {
  try {
    return pinKeys(JSON.parse(readFileSync(file, "utf8")).keys);
  } catch {
    return new Map();
  }
}

// The entries of release/keys.json as public keys. Each field must hold a key
// of exactly its algorithm, so the two-algorithm rule cannot collapse into
// one; an entry that does not is left out, and a release signed only by it is
// refused.
export function pinKeys(entries) {
  const keys = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!SHAPES.key.test(String(entry?.id))) continue;
    try {
      const pair = Object.fromEntries(Object.entries(ALGORITHMS).map(([name, type]) => {
        const key = createPublicKey({ key: Buffer.from(entry[name], "base64"), format: "der", type: "spki" });
        if (key.asymmetricKeyType !== type) throw new Error(`${name} is not an ${type} key`);
        return [name, key];
      }));
      keys.set(entry.id, pair);
    } catch {
      // Not a key of both algorithms.
    }
  }
  return keys;
}

const exact = (value, keys) => value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join() === [...keys].sort().join();

function check(condition, field) {
  if (!condition) throw new ReleaseSignatureError(`release.json has an invalid ${field}`);
}

// The manifest object from its text, shape-checked field by field.
export function parseManifest(text) {
  check(typeof text === "string" && text.length <= MAX_BYTES, "size");
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new ReleaseSignatureError("release.json is not JSON");
  }
  check(exact(manifest, ["version", "tag", "commit", "npm", "image", "upgrade"]), "set of fields");
  check(VERSION.test(manifest.version), "version");
  check(manifest.tag === `v${manifest.version}`, "tag");
  check(SHAPES.commit.test(manifest.commit), "commit");
  const { npm, image, upgrade } = manifest;
  check(exact(npm, ["name", "file", "sha512"]) && npm.name === PACKAGE_NAME && npm.file === `factory-${manifest.version}.tgz` && SHAPES.sha512.test(npm.sha512), "npm entry");
  check(exact(image, ["name", "digest", "inputs"]) && SHAPES.image.test(image.name) && SHAPES.digest.test(image.digest) && SHAPES.inputs.test(image.inputs), "image entry");
  check(upgrade === null || exact(upgrade, ["upgrades_from", "migrations", "manual_steps", "workflow_changes", "breaking"]), "upgrade entry");
  return manifest;
}

// One plain reason the signature file does not hold for `bytes`, or null.
function signatureProblem(bytes, sigText, keys) {
  if (!(keys instanceof Map) || !keys.size) return "this factory has no release key pinned";
  let signatures;
  try {
    signatures = JSON.parse(sigText).signatures;
  } catch {
    return "release.json.sig is not JSON";
  }
  if (!Array.isArray(signatures)) return "release.json.sig lists no signatures";
  let known = false;
  for (const entry of signatures) {
    const key = typeof entry?.key === "string" ? keys.get(entry.key) : undefined;
    if (!key) continue;
    known = true;
    const holds = Object.entries(ALGORITHMS).every(([name]) => {
      try {
        return typeof entry[name] === "string" && verify(null, bytes, key[name], Buffer.from(entry[name], "base64"));
      } catch {
        return false;
      }
    });
    if (holds) return null;
  }
  return known ? "its signature does not verify" : "it is not signed by a pinned release key";
}

// { manifest } when `text` is signed by a pinned key with both algorithms,
// else { error } with one plain reason. The bytes signed are the file's bytes.
export function verifySignedRelease(text, sigText, { keys = readReleaseKeys() } = {}) {
  if (!postQuantumAvailable()) return { error: "this Node cannot check the release's ML-DSA signature; run the factory on Node 24 or newer" };
  const problem = signatureProblem(Buffer.from(String(text)), sigText, keys);
  if (problem) return { error: problem };
  try {
    return { manifest: parseManifest(text) };
  } catch (error) {
    if (error instanceof ReleaseSignatureError) return { error: error.message };
    throw error;
  }
}

// The signed manifest of release v<version> from its GitHub release:
// { manifest } or { error } with one sentence. Nothing else is trusted.
export async function fetchSignedRelease(version, { fetch = globalThis.fetch, keys, repository = RELEASE_REPOSITORY, timeoutMs = 10000 } = {}) {
  const fail = (reason) => ({ error: `Release v${version} cannot be verified: ${reason}.` });
  const texts = [];
  for (const name of [MANIFEST_ASSET, SIGNATURE_ASSET]) {
    try {
      const answer = await getFollowing(releaseAssetUrl(version, name, repository), { fetch, timeoutMs });
      if (!answer.ok) return fail(answer.status === 404 && name === SIGNATURE_ASSET ? "it is not signed yet" : `${name} could not be read (HTTP ${answer.status})`);
      if (Number(answer.headers?.get?.("content-length")) > MAX_BYTES) return fail(`${name} is too large`);
      const text = await answer.text();
      if (text.length > MAX_BYTES) return fail(`${name} is too large`);
      texts.push(text);
    } catch (error) {
      return fail(`${name} could not be read (${String(error?.message ?? error).split("\n")[0]})`);
    }
  }
  const result = verifySignedRelease(texts[0], texts[1], keys ? { keys } : {});
  if (result.error) return fail(result.error);
  if (result.manifest.version !== version) return fail(`release.json is for ${result.manifest.version}`);
  return result;
}

// The upgrade.json text the update reads (core/upgrade.mjs), from a signed
// manifest; null for a release that carries none (a prerelease).
export function upgradeText(manifest) {
  return manifest.upgrade ? JSON.stringify({ version: manifest.version, ...manifest.upgrade }) : null;
}

export const sha512Hex = (bytes) => createHash("sha512").update(bytes).digest("hex");

// For bin/release: the manifest text CI writes, checked by the same parser.
export function buildManifest({ version, commit, tarball, image, upgrade }) {
  const manifest = {
    version,
    tag: `v${version}`,
    commit,
    npm: { name: PACKAGE_NAME, file: `factory-${version}.tgz`, sha512: sha512Hex(tarball) },
    image,
    upgrade: upgrade ?? null,
  };
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  parseManifest(text);
  return text;
}

// Private key files: PKCS#8 DER sealed with AES-256-GCM under a key that
// scrypt derives from the passphrase (N = 2^17, r = 8, p = 1), so a stolen
// file costs about 128 MiB of memory per guess. Node's own encrypted PEM
// uses PBKDF2 at 2048 rounds, which is too cheap.
const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
export const MIN_PASSPHRASE = 16;

export function sealPrivateKey(key, passphrase) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const wrap = scryptSync(passphrase, salt, 32, SCRYPT);
  const cipher = createCipheriv("aes-256-gcm", wrap, iv);
  const data = Buffer.concat([cipher.update(key.export({ format: "der", type: "pkcs8" })), cipher.final()]);
  return `${JSON.stringify({ kdf: "scrypt", N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString("base64"), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") }, null, 2)}\n`;
}

export function openPrivateKey(text, passphrase) {
  const sealed = JSON.parse(text);
  if (sealed.kdf !== "scrypt") throw new Error("not a release key file");
  const wrap = scryptSync(passphrase, Buffer.from(sealed.salt, "base64"), 32, { N: sealed.N, r: sealed.r, p: sealed.p, maxmem: SCRYPT.maxmem });
  const decipher = createDecipheriv("aes-256-gcm", wrap, Buffer.from(sealed.iv, "base64"));
  decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
  let der;
  try {
    der = Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64")), decipher.final()]);
  } catch {
    throw new Error("wrong passphrase");
  }
  return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
}

// For bin/release: a new key pair of each algorithm. `keys` is the entry for
// release/keys.json; `private` holds the private KeyObjects, or, with a
// passphrase, their sealed files.
export function generateReleaseKeys(id, passphrase) {
  const entry = { id };
  const secrets = {};
  for (const [name, type] of Object.entries(ALGORITHMS)) {
    const { publicKey, privateKey } = generateKeyPairSync(type);
    entry[name] = publicKey.export({ format: "der", type: "spki" }).toString("base64");
    secrets[name] = passphrase ? sealPrivateKey(privateKey, passphrase) : privateKey;
  }
  return { keys: entry, private: secrets };
}

// For bin/release: the release.json.sig text for `text`, with private keys
// { ed25519, ml_dsa_65 }: KeyObjects, or sealed files opened with `passphrase`.
export function signManifest(text, id, privateKeys, passphrase) {
  const bytes = Buffer.from(text);
  const entry = { key: id };
  for (const [name, type] of Object.entries(ALGORITHMS)) {
    const key = typeof privateKeys[name] === "string" ? openPrivateKey(privateKeys[name], passphrase) : privateKeys[name];
    if (key.asymmetricKeyType !== type) throw new Error(`the ${name} key file holds another kind of key`);
    entry[name] = sign(null, bytes, key).toString("base64");
  }
  return `${JSON.stringify({ signatures: [entry] }, null, 2)}\n`;
}

// A short fingerprint of a keys.json entry, for the maintainer to compare.
export function keyFingerprint(entry) {
  return createHash("sha256").update(String(entry?.ed25519)).update("\0").update(String(entry?.ml_dsa_65)).digest("hex").slice(0, 16);
}
