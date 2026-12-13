// Where a release's files are, and the one GET that reads them. A plain GET
// of a public file: only a user agent goes along, never user data.

export const RELEASE_REPOSITORY = "jaiphlang/factory";

export function releaseAssetUrl(version, name, repository = RELEASE_REPOSITORY) {
  return `https://github.com/${repository}/releases/download/v${version}/${name}`;
}

// A public GET that follows GitHub's redirect (the asset URL answers 302 and
// the file is on another host) by hand, at most five hops, https only. The
// answer of the last hop is returned.
export async function getFollowing(url, { fetch = globalThis.fetch, timeoutMs = 10000, headers = {} } = {}) {
  let target = url;
  for (let hop = 0; hop < 6; hop++) {
    const answer = await fetch(target, { method: "GET", redirect: "manual", headers, signal: AbortSignal.timeout(timeoutMs) });
    const to = [301, 302, 303, 307, 308].includes(answer.status) ? answer.headers?.get?.("location") : null;
    if (!to) return answer;
    target = new URL(to, target).href;
    if (!target.startsWith("https://")) throw new Error("a redirect left https");
  }
  throw new Error("too many redirects");
}
