// The token that guards the UI and API (docs/configuration.md#the-ui-token).
//
// `jaiph-factory init` stores a random one in the state directory, readable
// by its owner only: never in factory.json or anywhere in the repository,
// and never in the clone the agent container sees. FACTORY_TOKEN, when set,
// wins over it; FACTORY_TOKEN=off runs without one, on loopback only.
//
// The token itself is written to the log once, as a login link, the first
// time a factory starts with a new stored token. Nothing else logs it, and
// no API answer contains it.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const TOKEN_OFF = "off";

// Constant-time comparison of a given secret with the expected one. An empty
// expected value matches nothing. Sessions, API tokens and the UI token all use it.
export function sameToken(given, expected) {
  if (!expected) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && timingSafeEqual(a, b);
}

export const tokenFile = (stateDir) => join(stateDir, "token");
// Present once the login link for the stored token has been printed.
const shownFile = (stateDir) => join(stateDir, "token-shown");

export function readToken(stateDir) {
  try {
    return readFileSync(tokenFile(stateDir), "utf8").trim();
  } catch {
    return "";
  }
}

// Stores a new random token, owner-only, and returns it. Without `replace`
// a token already stored is kept and returned. A new token is announced
// again on the next start (or by announceToken).
export function createToken(stateDir, { replace = false } = {}) {
  const kept = readToken(stateDir);
  if (kept && !replace) return kept;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("base64url");
  const file = tokenFile(stateDir);
  rmSync(file, { force: true });
  writeFileSync(file, `${token}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(file, 0o600);
  rmSync(shownFile(stateDir), { force: true });
  return token;
}

// Which token guards this factory, and where it came from:
//   env     FACTORY_TOKEN holds it
//   stored  the state directory's token file holds it
//   off     FACTORY_TOKEN=off: no token, by choice
//   none    no token and no choice: an install older than the stored token
export function resolveToken(env, stateDir) {
  const given = env.FACTORY_TOKEN ?? "";
  if (given === TOKEN_OFF) return { token: "", source: "off" };
  if (given) return { token: given, source: "env" };
  const stored = readToken(stateDir);
  return stored ? { token: stored, source: "stored" } : { token: "", source: "none" };
}

// What the start log says about the token, given the address it serves at.
// The login link carries the token in the fragment, which browsers never
// send to a server or put in a Referer. It is printed once per stored token.
export function announceToken(config, url, log) {
  if (config.tokenSource === "stored" && !existsSync(shownFile(config.stateDir))) {
    log(`open ${url}/#token=${encodeURIComponent(config.token)} to sign in (this link is printed once; the token is in ${tokenFile(config.stateDir)})`);
    writeFileSync(shownFile(config.stateDir), "");
    return;
  }
  if (config.tokenSource === "stored") return log(`open ${url} (token required; it is in ${tokenFile(config.stateDir)})`);
  if (config.tokenSource === "env") return log(`open ${url} (token required: FACTORY_TOKEN)`);
  log(`open ${url}`);
  if (config.tokenSource === "off") log("warning: FACTORY_TOKEN=off, so the UI and API take any request from this machine without a token");
  else log("warning: no token guards the UI and API, so any program on this machine can use them. Set one from the banner in the UI, or run jaiph-factory init");
}
