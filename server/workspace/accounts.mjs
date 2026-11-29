// The accounts setting of factory.json and the OAuth client secret
// (docs/configuration.md#accounts). Accounts are on when "accounts.github" is set:
//
//   "accounts": {
//     "github": { "client_id": "Iv1.0123456789abcdef" },
//     "users": { "octocat": "admin" },
//     "teams": { "my-org/reviewers": "approver" },
//     "public_url": "https://factory.example.com",
//     "trusted_proxies": ["10.0.0.5"]
//   }
//
// The client secret is never in factory.json: FACTORY_GITHUB_CLIENT_SECRET,
// else the file github-client-secret in the state directory.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { isRole } from "../core/roles.mjs";

const KEYS = ["github", "users", "teams", "public_url", "trusted_proxies"];
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const TEAM = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

export const NO_ACCOUNTS = Object.freeze({ enabled: false, clientId: "", users: {}, teams: {}, publicUrl: "", trustedProxies: [] });

function roleMap(value, name, valid) {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`accounts.${name} maps names to roles`);
  const out = {};
  for (const [key, role] of Object.entries(value)) {
    if (!valid.test(key)) throw new Error(`accounts.${name}: "${key}" is not a ${name === "users" ? "GitHub login" : "team like org/team-slug"}`);
    if (!isRole(role)) throw new Error(`accounts.${name}.${key} must be viewer, approver or admin`);
    out[key.toLowerCase()] = role;
  }
  return out;
}

// factory.json's "accounts", checked; the shape the server reads.
export function normalizeAccounts(raw) {
  if (raw === undefined || raw === null) return NO_ACCOUNTS;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("accounts is an object");
  for (const key of Object.keys(raw)) if (!KEYS.includes(key)) throw new Error(`unknown key "accounts.${key}"`);
  const { github } = raw;
  if (github !== undefined && (!github || typeof github !== "object" || Array.isArray(github) || typeof github.client_id !== "string" || !github.client_id.trim() || /\s/.test(github.client_id))) {
    throw new Error("accounts.github needs a client_id, the OAuth app's Client ID");
  }
  let publicUrl = "";
  if (raw.public_url !== undefined && raw.public_url !== "") {
    let url;
    try {
      url = new URL(String(raw.public_url));
    } catch {
      throw new Error("accounts.public_url must be a URL like https://factory.example.com");
    }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("accounts.public_url must be an http(s) address without credentials, a query or a fragment");
    publicUrl = url.origin + url.pathname.replace(/\/+$/, "");
  }
  const proxies = raw.trusted_proxies ?? [];
  if (!Array.isArray(proxies) || proxies.some((entry) => typeof entry !== "string" || !entry.trim())) throw new Error("accounts.trusted_proxies is a list of proxy addresses");
  return {
    enabled: Boolean(github),
    clientId: github ? github.client_id.trim() : "",
    users: roleMap(raw.users, "users", LOGIN),
    teams: roleMap(raw.teams, "teams", TEAM),
    publicUrl,
    trustedProxies: proxies.map((entry) => entry.trim().toLowerCase()),
  };
}

// The OAuth client secret, or "". Never part of a status or a log.
export function readClientSecret(env, stateDir) {
  if (env.FACTORY_GITHUB_CLIENT_SECRET) return env.FACTORY_GITHUB_CLIENT_SECRET.trim();
  try {
    return readFileSync(join(stateDir, "github-client-secret"), "utf8").trim();
  } catch {
    return "";
  }
}
