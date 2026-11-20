// Calls to another factory's API: a child this one delegates to or
// controls, or the parent above it. The token stays in the control plane.

import { clip } from "../core/text.mjs";

const TIMEOUT_MS = 10000;

export const failure = (message, status = 0) => Object.assign(new Error(message), { status });

// Children from factory.json, then the ones added on the Settings page.
export function allChildren(factory) {
  return [
    ...factory.config.children.map((child) => ({ ...child, source: "config" })),
    ...(factory.store.state.children ?? []).map((child) => ({ ...child, source: "settings" })),
  ];
}

export function tokenOf(factory, child) {
  return child.token_env ? factory.config.env[child.token_env] ?? "" : child.token ?? "";
}

// True when the address is this factory's own API.
export function isSelf(factory, href) {
  const url = new URL(href);
  const { host, port, publicHosts } = factory.config;
  if (publicHosts.includes(url.host)) return true;
  // Node's hostname for an IPv6 address may or may not keep the brackets.
  const name = url.hostname.replace(/^\[|\]$/g, "");
  const local = ["127.0.0.1", "localhost", "::1", String(host).replace(/^\[|\]$/g, "")].includes(name);
  return local && Number(url.port || (url.protocol === "https:" ? 443 : 80)) === Number(port);
}

// One call to a child's API (or the parent's: `child.label` names it). A
// failure carries the HTTP status, or 0 when the child could not be reached.
// No message contains the token.
export async function request(factory, child, method, path, body, timeoutMs = TIMEOUT_MS) {
  const token = tokenOf(factory, child);
  const who = child.label ?? `child "${child.id}"`;
  let response;
  let text;
  try {
    response = await fetch(`${child.url}/api${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      // A redirect could carry the token somewhere else.
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await response.text();
  } catch (error) {
    throw failure(`cannot reach ${who} at ${child.url}: ${error.cause?.message ?? error.message}`);
  }
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    // Not JSON: the text is the message.
  }
  if (response.status === 401) {
    throw failure(token ? `${who} refused its token; check the token set for it` : `${who} needs a token; set one for it`, 401);
  }
  if (!response.ok) throw failure(`${who} answered ${response.status}: ${clip(String(data?.error ?? text), 300)}`, response.status);
  return data;
}
