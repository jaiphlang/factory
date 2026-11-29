// API tokens for people and automation (docs/api-tokens.md). Each has a
// role and an expiry and can be revoked. The value is 32 random bytes shown
// once at creation; the store keeps only its SHA-256, which is enough
// because the value has full entropy. A lookup hashes what was presented and
// compares it to every stored hash in constant time. The store is the file
// api-tokens.json in the state directory, owner-only; a missing or unreadable
// file is an empty store. Nothing here logs or returns a value after creation.

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { isRole } from "../core/roles.mjs";
import { sameToken } from "./token.mjs";

export const TOKEN_PREFIX = "fct_";
export const MAX_DAYS = 365;
const MAX_TOKENS = 200;
const KINDS = ["user", "automation"];
const DAY_MS = 24 * 60 * 60 * 1000;

const hashOf = (value) => createHash("sha256").update(String(value)).digest("hex");

// What a listing shows: metadata and the short prefix, never the hash.
const view = (record) => ({
  id: record.id, prefix: record.prefix, name: record.name, kind: record.kind, user: record.user, role: record.role,
  created_at: record.created_at, created_by: record.created_by, expires_at: record.expires_at, revoked_at: record.revoked_at,
});

export class ApiTokens {
  constructor(stateDir, { now = () => Date.now() } = {}) {
    this.file = stateDir ? join(stateDir, "api-tokens.json") : "";
    this.dir = stateDir;
    this.now = now;
    this.records = [];
    this.stamp = "";
  }

  // The file again when it changed on disk; an absent or damaged one is empty.
  load() {
    let stamp = "";
    try {
      const info = statSync(this.file);
      stamp = `${info.mtimeMs}:${info.size}`;
      if (stamp === this.stamp) return this.records;
      const parsed = JSON.parse(readFileSync(this.file, "utf8"));
      this.records = Array.isArray(parsed) ? parsed.filter((entry) => entry && typeof entry.hash === "string") : [];
    } catch {
      this.records = [];
    }
    this.stamp = stamp;
    return this.records;
  }

  save() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(this.records, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, this.file);
    this.stamp = "";
  }

  list() {
    return this.load().map(view);
  }

  // `fields`: { name, kind, user, role, days }. Returns { token, ...listing }; the
  // value is in no other answer.
  create({ name, kind, user = "", role, days }, createdBy) {
    const label = String(name ?? "").trim();
    if (!label || label.length > 80) throw new TypeError("Give the token a name of up to 80 characters.");
    if (!KINDS.includes(kind)) throw new TypeError("A token is for a user or for automation.");
    const person = String(user ?? "").trim();
    if (kind === "user" && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(person)) throw new TypeError("A token for a user needs that person's GitHub login.");
    if (!isRole(role)) throw new TypeError("The role is viewer, approver or admin.");
    if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new TypeError(`The expiry is 1 to ${MAX_DAYS} days.`);
    this.load();
    if (this.records.length >= MAX_TOKENS) throw new TypeError("Too many tokens. Remove the expired ones first.");
    const value = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const record = {
      id: randomBytes(6).toString("hex"),
      prefix: value.slice(0, TOKEN_PREFIX.length + 4),
      hash: hashOf(value),
      name: label,
      kind,
      user: kind === "user" ? person : "",
      role,
      created_at: new Date(this.now()).toISOString(),
      created_by: createdBy,
      expires_at: new Date(this.now() + days * DAY_MS).toISOString(),
      revoked_at: "",
    };
    this.records.push(record);
    this.save();
    return { token: value, ...view(record) };
  }

  // Marks a token revoked; false when there is none by that id.
  revoke(id) {
    const record = this.load().find((entry) => entry.id === id);
    if (!record) return false;
    if (!record.revoked_at) {
      record.revoked_at = new Date(this.now()).toISOString();
      this.save();
    }
    return true;
  }

  // Who a presented value is: { status: "unknown" | "ok" | "revoked" | "expired", record? }.
  // Every stored hash is compared, so the time does not say which one matched.
  check(value) {
    if (!String(value).startsWith(TOKEN_PREFIX)) return { status: "unknown" };
    const hash = hashOf(value);
    let found = null;
    for (const record of this.load()) if (sameToken(hash, record.hash)) found = record;
    if (!found) return { status: "unknown" };
    if (found.revoked_at) return { status: "revoked" };
    if (!(Date.parse(found.expires_at) > this.now())) return { status: "expired" };
    return { status: "ok", record: view(found) };
  }
}
