// HTTP surface of the control plane: a JSON API under /api and the static UI.
//
// The API can queue work for a coding agent, so it is guarded even on
// loopback: the Host header must be one we serve (blocks DNS rebinding), a
// cross-origin Origin is refused, and writes must be JSON (a plain HTML form
// cannot send that). With a token (FACTORY_TOKEN, or the one init stored),
// every API call also needs it, as a bearer header or the cookie set by
// POST /api/login. Only FACTORY_TOKEN=off, or an install from before init
// stored one, runs without. The workflows' token (config.flowsToken, made
// at each start and given to the host worker's flows through the file
// FACTORY_API names, server/core/api-file.mjs) opens only FLOWS_CALLS:
// filing and reading issues, and marking an outcome reported.
// With accounts on (accounts.mjs) a person signs in with GitHub instead, and
// every call is checked against their role (server/core/roles.mjs).
//
// This file is the guard, the dispatcher and the static file server. The
// routes themselves are one file per topic next to it.

import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";

import { ActionError, FileError, HttpError, SkillError } from "../core/errors.mjs";
import { createAccounts } from "./accounts.mjs";
import { controlRoutes } from "./control.mjs";
import { fileRoutes } from "./files.mjs";
import { issueRoutes } from "./issues.mjs";
import { runRoutes } from "./runs.mjs";

const ROUTES = [controlRoutes, issueRoutes, fileRoutes, runRoutes];
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
};
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "media-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

// What the workflows' token may call: [method, head, id?, sub?].
const FLOWS_CALLS = [
  ["GET", "issues", false, ""],
  ["POST", "issues", false, ""],
  ["GET", "issues", true, ""],
  ["POST", "issues", true, "reported"],
];

const flowsCall = (method, head, id, sub) => FLOWS_CALLS.some(([m, h, withId, s]) => m === method && h === head && Boolean(id) === withId && (sub ?? "") === s);

async function readBody(request, limit = 1_000_000) {
  if (!/^application\/json\b/i.test(request.headers["content-type"] ?? "")) {
    throw new HttpError(415, "send application/json");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, "request body too large");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
    return body;
  } catch {
    throw new HttpError(400, "request body must be a JSON object");
  }
}

function send(response, status, body, headers = {}) {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  response.writeHead(status, {
    "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  response.end(payload);
  return true;
}

function statusOf(error) {
  if (error instanceof HttpError) return error.status;
  if (error instanceof ActionError) return 409;
  if (error instanceof FileError || error instanceof SkillError) return 400;
  return 500;
}

// `context` is everything a route may use: config, store, factory, workers,
// runs, repo, files, skills.
export function createHandler(context, { webDir, mermaid }) {
  const { config } = context;
  const accounts = context.accounts ?? (context.accounts = createAccounts(context));
  // Read config.port at request time: with FACTORY_PORT=0 it is only known
  // once the server is listening.
  const allowedHost = (host) =>
    ["127.0.0.1", "localhost", "[::1]", config.host].some((name) => host === `${name}:${config.port}`) ||
    config.publicHosts.includes(host) || (config.accounts?.publicUrl && new URL(config.accounts.publicUrl).host === host);

  function guard(request) {
    const host = request.headers.host ?? "";
    if (!allowedHost(host)) throw new HttpError(421, `unexpected Host header "${host}"; add it to FACTORY_PUBLIC_HOSTS`);
    const origin = request.headers.origin;
    if (origin && new URL(origin).host !== host) throw new HttpError(403, "cross-origin request refused");
  }

  async function api(request, response, url) {
    const { method } = request;
    const [head, id, sub, ...rest] = url.pathname.slice(4).split("/").filter(Boolean).map(decodeURIComponent);

    // Sign-in, and who is asking: no sign-in needed.
    const open = await accounts.publicRoute(request, url, { head, id, sub });
    if (open) return send(response, open.status, open.body ?? "", open.headers);
    if (head === "login" && method === "POST") {
      return send(response, 200, { ok: true }, { "set-cookie": accounts.tokenLogin(await readBody(request), request) });
    }
    const principal = accounts.identify(request);
    if (!principal) throw new HttpError(401, "token required");
    // The workflows' token opens only the calls it needs.
    if (principal.kind === "flows" && !flowsCall(method, head, id, sub)) throw new HttpError(401, "token required");

    const call = {
      method,
      head,
      id,
      sub,
      rest,
      url,
      // An image upload is base64 in JSON, so it may be larger.
      body: method === "POST" ? await readBody(request, head === "attachments" || (head === "issues" && !id) ? 15_000_000 : 1_000_000) : null,
      principal,
      // Who a write is recorded as: the signed-in user, the token or "human" (core/actor.mjs).
      by: accounts.actor(principal),
      send: (status, body, headers) => send(response, status, body, headers),
      image: (stream, size, type, headers = {}) => {
        response.writeHead(200, {
          "content-type": type,
          "content-length": size,
          "cache-control": "private, max-age=31536000, immutable",
          "content-security-policy": "default-src 'none'",
          "x-content-type-options": "nosniff",
          ...headers,
        });
        stream.pipe(response);
        return true;
      },
      download: (stream, size, name) => {
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": size,
          "content-disposition": `attachment; filename="${String(name).replace(/[^\w.-]/g, "_")}"`,
          "x-content-type-options": "nosniff",
        });
        stream.pipe(response);
        return true;
      },
    };
    await accounts.permit(principal, call);
    const own = await accounts.routes(request, call);
    if (own) return send(response, own.status, own.body, own.headers);
    for (const route of ROUTES) {
      if (await route(context, call)) return true;
    }
    throw new HttpError(404, "no such endpoint");
  }

  function serveStatic(response, url) {
    if (url.pathname === "/vendor/mermaid.min.js") {
      if (!mermaid) return send(response, 404, "mermaid is not vendored");
      response.writeHead(200, { "content-type": TYPES[".js"], "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" });
      return createReadStream(mermaid).pipe(response);
    }
    const relative = normalize(url.pathname === "/" ? "/index.html" : url.pathname);
    const file = join(webDir, relative);
    if (!file.startsWith(webDir + sep) || !existsSync(file) || !statSync(file).isFile()) {
      return send(response, 404, "not found");
    }
    response.writeHead(200, {
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
      "cache-control": "no-cache",
      "content-security-policy": CSP,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    return createReadStream(file).pipe(response);
  }

  return async function handle(request, response) {
    try {
      guard(request);
      const url = new URL(request.url, "http://factory.local");
      if (url.pathname === "/healthz") return send(response, 200, { status: "ok" });
      if (url.pathname.startsWith("/api/")) return await api(request, response, url);
      if (!["GET", "HEAD"].includes(request.method)) throw new HttpError(405, "method not allowed");
      return serveStatic(response, url);
    } catch (error) {
      const code = statusOf(error);
      if (code === 500) console.error(error);
      if (!response.headersSent) send(response, code, { error: error.message });
      else response.end();
      return true;
    }
  };
}
