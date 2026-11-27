// The factory's HTTP API for its own workflows. A flow that files issues
// (an import, an audit) or reads how they ended (a write-back) calls the
// API like any client. The host worker's flows get FACTORY_API, the path of
// a file in the state directory that holds {url, token}: the address the
// factory listens on and a token made at each start that opens only the
// issue calls (FLOWS_CALLS in server/http/index.mjs). The file is written
// once the server listens, so the address is known even with port 0, and
// it is never printed: a flow reads it, and the agent container has no
// FACTORY_API (docker/worker-entrypoint.sh grants it empty).

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const apiFile = (stateDir) => join(stateDir, "api.json");

export function makeFlowsToken() {
  return randomBytes(24).toString("hex");
}

// Where the host worker's flows reach the API: loopback when the factory
// listens on every address, else the address it listens on.
export function apiUrl(config) {
  const host = ["", "0.0.0.0", "::"].includes(config.host ?? "") ? "127.0.0.1" : config.host;
  return `http://${host.includes(":") ? `[${host}]` : host}:${config.port}`;
}

export function writeApiFile(config) {
  const file = apiFile(config.stateDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ url: apiUrl(config), token: config.flowsToken ?? "" })}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}
