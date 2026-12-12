// Who is calling, and what their role allows (docs/configuration.md#accounts).
//
// Without accounts the UI token is the only identity, an admin. With
// accounts on, a person signs in with GitHub and gets a server-side session;
// FACTORY_TOKEN stays an admin for factory-to-factory calls. Every write
// asks the provider again for the person's teams, so a role taken away stops
// working on the next write. Nothing here logs or returns a secret.

import { actorOf } from "../core/actor.mjs";
import { HttpError } from "../core/errors.mjs";
import { atLeast, higher, requiredRole } from "../core/roles.mjs";
import { ApiTokens, readClientSecret, sameToken } from "../workspace/index.mjs";
import { githubProvider } from "./github-login.mjs";
import { SESSION_COOKIE, SESSION_SECONDS, Sessions, States } from "./sessions.mjs";

const CALLBACK = "/api/auth/github/callback";
const STATE_COOKIE = "factory_oauth_state";
// How long a read trusts the teams it last fetched; a write never does.
const READ_TTL_MS = 60_000;

// Browsers keep cookies per host, not per port, so two factories on one
// host (127.0.0.1:7433 and 127.0.0.1:7434) would overwrite each other's
// cookies and sign each other out. A cookie's name carries the port the
// browser used, when the Host header has one.
export function cookieName(request, base) {
  const port = /:(\d+)$/.exec(String(request?.headers?.host ?? ""))?.[1];
  return port ? `${base}_${port}` : base;
}

const readCookie = (request, name) => {
  const value = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(request.headers.cookie ?? "")?.[1];
  try {
    return value === undefined ? "" : decodeURIComponent(value);
  } catch {
    return "";
  }
};

// This port's cookie, else one set before names carried the port. A value
// from another factory is still checked against this factory's token or
// sessions, so the fallback lets nothing in.
const cookieOf = (request, base) => readCookie(request, cookieName(request, base)) || readCookie(request, base);

// The role a login holds: its own entry, or the highest of the teams it is in.
export function roleOf(accounts, login, teams = []) {
  let role = accounts.users[String(login).toLowerCase()] ?? "";
  for (const team of teams) if (accounts.teams[team]) role = higher(role, accounts.teams[team]);
  return role;
}

export function createAccounts(context, { sessions = new Sessions(), states = new States(), now = () => Date.now() } = {}) {
  const { config } = context;
  const on = () => Boolean(config.accounts?.enabled);
  const secret = () => readClientSecret(config.env ?? {}, config.stateDir);
  const provider = () => context.identityProvider ?? githubProvider({ clientId: config.accounts.clientId, clientSecret: secret(), apiBase: config.githubApi || undefined });
  const tokens = context.apiTokens ?? new ApiTokens(config.stateDir, { now });
  const teamsMapped = () => Object.keys(config.accounts.teams).length > 0;

  // https directly, or by X-Forwarded-Proto from a proxy named in accounts.trusted_proxies.
  function secure(request) {
    if (request.socket?.encrypted) return true;
    const peer = String(request.socket?.remoteAddress ?? "").toLowerCase().replace(/^::ffff:/, "");
    const trusted = config.accounts?.trustedProxies ?? [];
    if (!trusted.includes(peer) && !(trusted.includes("loopback") && ["127.0.0.1", "::1"].includes(peer))) return false;
    return String(request.headers["x-forwarded-proto"] ?? "").split(",").at(-1).trim().toLowerCase() === "https";
  }

  const cookie = (request, base, value, { path = "/", seconds, name = cookieName(request, base) }) =>
    `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=${path}; Max-Age=${seconds}${secure(request) ? "; Secure" : ""}`;
  const clearing = (request, base, path = "/") => cookie(request, base, "", { path, seconds: 0 });
  // Signing out also clears a cookie set before names carried the port.
  const clearingBoth = (request, base) => [clearing(request, base), cookie(request, base, "", { seconds: 0, name: base })];

  const redirectUri = (request) => `${config.accounts.publicUrl || `${secure(request) ? "https" : "http"}://${request.headers.host}`}${CALLBACK}`;
  const scope = () => (teamsMapped() ? "read:user read:org" : "read:user");
  const back = (request, code) => ({ status: 302, headers: { location: `/?signin=${code}`, "set-cookie": clearing(request, STATE_COOKIE, "/api/auth") } });

  async function callback(request, url) {
    const state = url.searchParams.get("state") ?? "";
    const bound = cookieOf(request, STATE_COOKIE);
    // The state must come back in the browser that asked, once.
    if (!state || !sameToken(state, bound) || !states.take(state)) return back(request, "state");
    const code = url.searchParams.get("code") ?? "";
    if (url.searchParams.get("error") || !code) return back(request, "denied");
    let identity;
    let teams = [];
    try {
      identity = await provider().exchange({ code, redirectUri: redirectUri(request) });
      if (teamsMapped()) teams = await provider().teams(identity.credential);
    } catch {
      return back(request, "failed");
    }
    const role = roleOf(config.accounts, identity.login, teams);
    if (!role) return back(request, "access");
    const id = sessions.create({ login: identity.login, credential: identity.credential, teams });
    return { status: 302, headers: { location: "/", "set-cookie": [clearing(request, STATE_COOKIE, "/api/auth"), cookie(request, SESSION_COOKIE, id, { seconds: SESSION_SECONDS })] } };
  }

  function start(request) {
    if (!secret()) return back(request, "setup");
    const state = states.issue();
    const location = provider().authorizeUrl({ state, redirectUri: redirectUri(request), scope: scope() });
    return { status: 302, headers: { location, "set-cookie": cookie(request, STATE_COOKIE, state, { path: "/api/auth", seconds: 600 }) } };
  }

  // The routes that need no sign-in: the sign-in flow and who is asking.
  // Returns { status, headers?, body? }, or null when the path is not one of them.
  async function publicRoute(request, url, { head, id, sub }) {
    if (head === "session" && request.method === "GET") {
      const who = identify(request);
      return { status: 200, body: {
        accounts: on(),
        user: who?.kind === "session" ? { login: who.login, role: who.role } : null,
        signed_in: Boolean(who) && who.kind !== "flows",
        // The sign-in screen offers the token only when there is one.
        token: Boolean(config.token),
      } };
    }
    if (head !== "auth" || id !== "github") return null;
    if (!on()) throw new HttpError(404, "accounts are not turned on");
    if (sub === "login" && request.method === "GET") return start(request);
    if (sub === "callback" && request.method === "GET") return callback(request, url);
    return null;
  }

  // The caller, without any network: { kind: "token" | "flows" | "open" | "session", role, login?, session? }, or null.
  function identify(request) {
    const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
    if (bearer && sameToken(bearer, config.token)) return { kind: "token", role: "admin", name: "token" };
    if (bearer && sameToken(bearer, config.flowsToken)) return { kind: "flows", role: "" };
    // An API token: a revoked or expired one is refused, never read as no token.
    const given = bearer ? tokens.check(bearer) : { status: "unknown" };
    if (given.status === "ok") return { kind: "api", role: given.record.role, name: given.record.name, login: given.record.user || "", tokenId: given.record.id };
    if (given.status !== "unknown") return null;
    const legacy = cookieOf(request, "factory_token");
    if (legacy && sameToken(legacy, config.token)) return { kind: "token", role: "admin", name: "token" };
    if (on()) {
      const session = sessions.get(cookieOf(request, SESSION_COOKIE));
      if (!session) return null;
      return { kind: "session", login: session.login, role: roleOf(config.accounts, session.login, session.teams), session };
    }
    return config.token ? null : { kind: "open", role: "admin", name: "token" };
  }

  // Throws unless `who` may make this call. A session's role is worked out
  // again: from the configured lists at once, and from GitHub's teams on
  // every write (a read reuses them for a minute).
  async function permit(who, call) {
    if (who.kind === "api") {
      const needed = requiredRole(call);
      if (!atLeast(who.role, needed)) throw new HttpError(403, `This token's role (${who.role}) cannot do this. Use a token with the ${needed} role.`);
      return;
    }
    if (who.kind !== "session") return;
    const needed = requiredRole(call);
    const { session } = who;
    let teams = session.teams;
    const write = needed !== "viewer";
    if (teamsMapped() && (write || now() - session.checkedAt > READ_TTL_MS)) {
      try {
        teams = await provider().teams(session.credential);
        Object.assign(session, { teams, checkedAt: now() });
      } catch (error) {
        // GitHub refusing the credential means no teams. Not answering keeps
        // what a read had, and stops a write.
        if (error.denied) teams = [];
        else if (write) throw new HttpError(503, "GitHub could not be reached to confirm your role. Try again in a moment.");
      }
    }
    const role = roleOf(config.accounts, session.login, teams);
    if (!role) {
      sessions.destroy(session);
      throw new HttpError(401, "You no longer have access to this factory.");
    }
    if (!atLeast(role, needed)) throw new HttpError(403, `Your role (${role}) cannot do this. Ask an admin for the ${needed} role.`);
  }

  // POST /api/login: the UI token for a cookie. With accounts on and no
  // token there is nothing to sign in with this way.
  function tokenLogin(body, request) {
    if (config.token ? !sameToken(body.token ?? "", config.token) : on()) throw new HttpError(401, "wrong token");
    return `${cookieName(request, "factory_token")}=${encodeURIComponent(config.token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`;
  }

  // Writes here reach the ledger, so Activity names who made them.
  const log = (by, note) => context.store?.logDispatch?.({ at: new Date().toISOString(), kind: "control", by, note });

  // Create, list and revoke API tokens (admin only, checked by permit).
  async function tokenRoutes({ method, id, sub, body, principal, by }) {
    if (method === "GET" && !id) return { status: 200, body: { tokens: tokens.list() } };
    if (method === "POST" && !id) {
      try {
        const { name, kind, user, role, days } = body;
        const made = tokens.create({ name, kind, user, role, days }, principal.login || principal.name || "token");
        await log(by, `created the API token ${made.name} (${made.role})`);
        return { status: 200, body: made };
      } catch (error) {
        if (error instanceof TypeError) throw new HttpError(400, error.message);
        throw error;
      }
    }
    if (method === "POST" && id && sub === "revoke") {
      if (!tokens.revoke(id)) throw new HttpError(404, "no such token");
      await log(by, `revoked the API token ${id}`);
      return { status: 200, body: { ok: true } };
    }
    return null;
  }

  // The session routes behind the sign-in: sign out, and end every session.
  async function routes(request, { method, head, id, sub, body, principal, by = "human" }) {
    if (head === "tokens") return tokenRoutes({ method, id, sub, body, principal, by });
    if (head === "logout" && method === "POST") {
      sessions.destroy(principal?.session);
      return { status: 200, body: { ok: true }, headers: { "set-cookie": [...clearingBoth(request, SESSION_COOKIE), ...clearingBoth(request, "factory_token")] } };
    }
    if (head === "sessions" && id === "end-all" && method === "POST") {
      const ended = sessions.clear();
      await log(by, `ended ${ended} signed-in session(s)`);
      return { status: 200, body: { ended }, headers: { "set-cookie": clearing(request, SESSION_COOKIE) } };
    }
    return null;
  }

  // What Settings shows. No secret, only whether the client secret is there.
  function info() {
    if (!on()) return { enabled: false };
    const { publicUrl, users, teams } = config.accounts;
    return {
      enabled: true,
      callback_url: publicUrl ? `${publicUrl}${CALLBACK}` : "",
      callback_path: CALLBACK,
      scope: scope(),
      secret_set: Boolean(secret()),
      users: Object.keys(users).length,
      teams: Object.keys(teams).length,
      sessions: sessions.size,
    };
  }

  return { on, identify, actor: (who) => actorOf(who, on()), permit, publicRoute, routes, tokenLogin, info, sessions };
}
