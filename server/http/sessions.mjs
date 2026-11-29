// Server-side sessions, in memory: a restart signs everyone out. The cookie
// holds a random id; only its hash is a key here, so a memory dump of the
// map does not list usable ids. Nothing in a session is ever sent to a client.

import { createHash, randomBytes } from "node:crypto";

export const SESSION_COOKIE = "factory_session";
export const SESSION_SECONDS = 7 * 24 * 60 * 60;
const MAX_SESSIONS = 500;

const keyOf = (id) => createHash("sha256").update(String(id)).digest("hex");

export class Sessions {
  constructor({ now = () => Date.now(), seconds = SESSION_SECONDS } = {}) {
    this.map = new Map();
    this.now = now;
    this.ms = seconds * 1000;
  }

  // `data` is { login, credential, teams, role }. Returns the id for the cookie.
  create(data) {
    const id = randomBytes(32).toString("base64url");
    if (this.map.size >= MAX_SESSIONS) this.map.delete(this.map.keys().next().value);
    this.map.set(keyOf(id), { ...data, createdAt: this.now(), checkedAt: this.now() });
    return id;
  }

  get(id) {
    if (!id) return null;
    const key = keyOf(id);
    const session = this.map.get(key);
    if (!session) return null;
    if (this.now() - session.createdAt > this.ms) {
      this.map.delete(key);
      return null;
    }
    return Object.assign(session, { key });
  }

  destroy(session) {
    if (session?.key) this.map.delete(session.key);
  }

  // Ends every session; returns how many there were.
  clear() {
    const count = this.map.size;
    this.map.clear();
    return count;
  }

  get size() {
    return this.map.size;
  }
}

// Single-use sign-in states. Each is bound to the browser that asked for it
// by a cookie holding the same value; taking one removes it.
export class States {
  constructor({ now = () => Date.now(), ttlMs = 10 * 60 * 1000 } = {}) {
    this.map = new Map();
    this.now = now;
    this.ttl = ttlMs;
  }

  issue() {
    const state = randomBytes(24).toString("base64url");
    for (const [key, at] of this.map) if (this.now() - at > this.ttl) this.map.delete(key);
    if (this.map.size >= MAX_SESSIONS) this.map.delete(this.map.keys().next().value);
    this.map.set(state, this.now());
    return state;
  }

  take(state) {
    const at = this.map.get(state);
    this.map.delete(state);
    return at !== undefined && this.now() - at <= this.ttl;
  }
}
