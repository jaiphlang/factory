// A signed release for tests: fresh keys, a release.json signed with them,
// and a stand-in fetch that serves the release's files the way GitHub and
// npm do. Nothing touches the network.

import { buildManifest, generateReleaseKeys, pinKeys, signManifest } from "../server/workspace/signed-release.mjs";

export const UPGRADE = { upgrades_from: "0.1.0", migrations: [], manual_steps: [], workflow_changes: [], breaking: false };

export function releaseKit({
  version = "0.2.0",
  commit = "c".repeat(40),
  tarball = Buffer.from("the package"),
  image = { name: "ghcr.io/jaiphlang/factory-worker", digest: `sha256:${"d".repeat(64)}`, inputs: "0123456789abcdef" },
  upgrade = UPGRADE,
  signed = true,
} = {}) {
  const made = generateReleaseKeys("test");
  const keys = pinKeys([made.keys]);
  const manifest = buildManifest({ version, commit, tarball, image, upgrade });
  const signature = signManifest(manifest, "test", made.private);
  const files = {
    [`https://github.com/jaiphlang/factory/releases/download/v${version}/release.json`]: manifest,
    [`https://registry.npmjs.org/@jaiph/factory/-/factory-${version}.tgz`]: tarball,
    [`https://github.com/jaiphlang/factory/releases/download/v${version}/factory-${version}.tgz`]: tarball,
  };
  if (signed) files[`https://github.com/jaiphlang/factory/releases/download/v${version}/release.json.sig`] = signature;
  const asked = [];
  const fetch = async (url) => {
    asked.push(url);
    const body = files[url];
    if (body === undefined) return { status: 404, ok: false, headers: { get: () => null } };
    const bytes = Buffer.from(body);
    return {
      status: 200,
      ok: true,
      headers: { get: () => null },
      text: async () => bytes.toString("utf8"),
      json: async () => JSON.parse(bytes.toString("utf8")),
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
    };
  };
  return { keys, manifest, signature, files, fetch, asked, private: made.private, entry: made.keys };
}
