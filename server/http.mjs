// HTTP surface of the control plane: a JSON API under /api and the static UI.
//
// The API can queue work for a coding agent, so it is guarded even on
// loopback: the Host header must be one we serve (blocks DNS rebinding), a
// cross-origin Origin is refused, and writes must be JSON (a plain HTML form
// cannot send that). With FACTORY_TOKEN set, every API call also needs the
// token, as a bearer header or the cookie set by POST /api/login.

import { timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";

import { ExtensionError, STEPS } from "./extensions.mjs";
import { ActionError } from "./factory.mjs";
import { FileError, checkPath } from "./files.mjs";
import { sha256 } from "./repo.mjs";
import { graphOf, resolveSource } from "./graph.mjs";
import { ACTIVE_STATES, HUMAN_STATES } from "./store.mjs";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};
const CSP = [
  "default-src 'self'",
  "script-src 'self' https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sameToken(given, expected) {
  const a = Buffer.from(String(given));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(request) {
  if (!/^application\/json\b/i.test(request.headers["content-type"] ?? "")) {
    throw new HttpError(415, "send application/json");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1_000_000) throw new HttpError(413, "request body too large");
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

function taskCard(task) {
  return {
    id: task.id,
    title: task.title,
    state: task.state,
    source: task.source,
    severity: task.severity,
    kind: task.kind,
    risk: task.risk,
    summary: task.summary,
    attempts: task.attempts,
    type: task.type ?? "task",
    external: task.external && { type: task.external.type, id: task.external.id, url: task.external.url, trusted: task.external.trusted },
    patch: task.patch && {
      files: task.patch.files,
      insertions: task.patch.insertions,
      deletions: task.patch.deletions,
      check: task.patch.check,
    },
    recommendation: task.review?.recommendation ?? "",
    error: task.state === "attention" ? String(task.error ?? "").split("\n")[0].slice(0, 200) : "",
    created_at: task.created_at,
    updated_at: task.updated_at,
  };
}

export function createHandler({ config, store, factory, workers, runs, repo, files, extensions, webDir, vendor }) {
  // Read config.port at request time: with FACTORY_PORT=0 it is only known
  // once the server is listening.
  const allowedHost = (host) =>
    ["127.0.0.1", "localhost", "[::1]", config.host].some((name) => host === `${name}:${config.port}`) ||
    config.publicHosts.includes(host);

  function guard(request) {
    const host = request.headers.host ?? "";
    if (!allowedHost(host)) throw new HttpError(421, `unexpected Host header "${host}"; add it to FACTORY_PUBLIC_HOSTS`);
    const origin = request.headers.origin;
    if (origin && new URL(origin).host !== host) throw new HttpError(403, "cross-origin request refused");
  }

  function authorized(request) {
    if (!config.token) return true;
    const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
    if (bearer && sameToken(bearer, config.token)) return true;
    const cookie = /(?:^|;\s*)factory_token=([^;]+)/.exec(request.headers.cookie ?? "")?.[1];
    return Boolean(cookie && sameToken(decodeURIComponent(cookie), config.token));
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
  }

  function status() {
    const tasks = store.listTasks();
    const counts = {};
    for (const task of tasks) counts[task.state] = (counts[task.state] ?? 0) + 1;
    return {
      project: config.project,
      paused: factory.paused,
      demo: config.demo,
      auth: Boolean(config.token),
      isolation: config.isolation,
      worker: { restarts: workers.restarts, log: workers.lines.slice(-40) },
      env: store.meta.env,
      agent: store.meta.agent ?? null,
      policy: factory.policy,
      base_branch: factory.baseBranch,
      check: factory.check,
      setup: factory.setup(),
      usage: factory.usage(),
      clone: {
        path: config.cloneDir,
        workspace: config.workspace,
        head: repo.head(),
        ahead: repo.ahead(),
        needs_sync: repo.needsSync(),
        sync_error: factory.syncProblem(),
        pull: store.meta.pull ?? null,
        busy: factory.laneBusy(),
      },
      config_file: config.configFile,
      budget: factory.budget(),
      counts,
      needs_you: tasks.filter((task) => HUMAN_STATES.includes(task.state)).map(taskCard),
      in_flight: store.meta.active.map((entry) => ({ ...entry, key: runs.keyForRunId(entry.run_id) })),
      last_error: factory.lastError,
      drop_folder: join(store.dir, "inbox"),
    };
  }

  function activity() {
    const events = [];
    for (const task of store.listTasks()) {
      for (const entry of task.history) {
        events.push({ at: entry.at, task: task.id, title: task.title, by: entry.by, text: entry.note || `${entry.from} → ${entry.to}`, state: entry.to });
      }
    }
    for (const entry of store.dispatches().slice(-200)) {
      if (entry.kind === "control") events.push({ at: entry.at, by: entry.by, text: `factory ${entry.note}` });
      else if (entry.schedule) events.push({ at: entry.at, by: entry.by ?? "cron", text: `started ${entry.def} (${entry.schedule})`, run_id: entry.run_id });
    }
    return events.sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 80);
  }

  async function api(request, response, url) {
    const { method } = request;
    const path = url.pathname.slice(4).split("/").filter(Boolean).map(decodeURIComponent);
    const [head, id, sub, ...rest] = path;

    if (head === "login" && method === "POST") {
      const body = await readBody(request);
      if (config.token && !sameToken(body.token ?? "", config.token)) throw new HttpError(401, "wrong token");
      return send(response, 200, { ok: true }, {
        "set-cookie": `factory_token=${encodeURIComponent(config.token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`,
      });
    }
    if (!authorized(request)) throw new HttpError(401, "token required");
    const body = method === "POST" ? await readBody(request) : null;

    if (head === "status" && method === "GET") return send(response, 200, status());
    if (head === "activity" && method === "GET") return send(response, 200, { events: activity() });

    if (head === "pause" && method === "POST") {
      factory.setPaused(body.paused);
      return send(response, 200, { paused: factory.paused });
    }
    if (head === "settings" && method === "POST") {
      factory.updateSettings(body);
      return send(response, 200, { policy: factory.policy, check: factory.check });
    }
    if (head === "selfcheck" && method === "POST") {
      const run = await factory.dispatch("selfcheck", {}, { by: "human" });
      return send(response, 202, { run_id: run.run_id });
    }
    if (head === "usage-probe" && method === "POST") {
      const run = await factory.dispatch("claude_usage", {}, { by: "human" });
      return send(response, 202, { run_id: run.run_id });
    }
    if (head === "clone" && method === "GET") return send(response, 200, { commits: repo.recentCommits(12), branch: factory.baseBranch });
    if (head === "clone" && id === "pull" && method === "POST") {
      const run = await factory.pullIntoWorkspace();
      return send(response, 202, { run_id: run.run_id });
    }
    if (head === "clone" && id === "sync" && method === "POST") {
      const run = await factory.retrySync();
      return send(response, 202, { run_id: run.run_id });
    }

    if (head === "files") {
      if (!id && method === "GET") {
        const path = url.searchParams.get("path");
        if (!path) return send(response, 200, { files: files.tree(), head: repo.head(), drift: repo.shippedDrift(), runs_dir: config.runsDir });
        return send(response, 200, { path, content: files.read(path), head: repo.head() });
      }
      if (id === "shipped" && method === "GET") {
        return send(response, 200, { content: files.readShipped(url.searchParams.get("path")) });
      }
      if (id === "check" && method === "POST") {
        return send(response, 200, await files.check(body.path, body.content ?? "", repo.head()));
      }
      if (id === "save" && method === "POST") {
        const list = Array.isArray(body.files) ? body.files : [];
        if (list.length === 0 || list.length > 20) throw new HttpError(400, "send 1 to 20 files");
        const saving = list.map((file) => ({ path: checkPath(file.path), content: String(file.content ?? "") }));
        // Adopting a shipped file as it ships now also records that, so the
        // "shipped version changed" notice goes away.
        const shipped = repo.shippedFiles();
        const recordPath = ".jaiph/factory/shipped.json";
        let record = null;
        for (const file of saving) {
          const key = file.path.replace(/^\.jaiph\/factory\//, "");
          if (shipped[key] && shipped[key] === sha256(Buffer.from(file.content))) {
            record ??= JSON.parse(files.read(recordPath));
            record.files[key] = shipped[key];
          }
        }
        if (record && !saving.some((file) => file.path === recordPath)) {
          saving.push({ path: recordPath, content: `${JSON.stringify(record, null, 2)}\n` });
        }
        const names = list.map((file) => file.path.split("/").pop()).join(", ");
        const message = String(body.message ?? "").trim().slice(0, 200) || `Edit ${names} in the factory UI`;
        const run = await factory.saveFiles(saving, message);
        return send(response, 202, { run_id: run.run_id });
      }
      if (id === "saves" && sub && method === "GET") {
        const record = store.meta.saves[sub];
        return send(response, 200, record ?? { status: "running" });
      }
      if (id === "prompt" && method === "POST") {
        return send(response, 201, factory.createFlowEdit(body.instruction));
      }
    }

    if (head === "agent-ping" && method === "POST") {
      const run = await factory.dispatch("agent_ping", {}, { by: "human" });
      return send(response, 202, { run_id: run.run_id });
    }

    if (head === "tasks") {
      if (!id && method === "GET") return send(response, 200, { tasks: store.listTasks().map(taskCard) });
      if (!id && method === "POST") {
        if (!String(body.title ?? "").trim()) throw new HttpError(400, "a title is required");
        const task = store.createTask({ title: body.title, body: body.body ?? "", source: body.source === "api" ? "api" : "human" });
        return send(response, 201, task);
      }
      const task = store.getTask(id);
      if (!task) throw new HttpError(404, `no such task: ${id}`);
      if (!sub && method === "GET") {
        return send(response, 200, {
          ...task,
          has_patch: store.readPatch(task.id) !== null,
          base_branch: factory.baseBranch,
          runs: task.runs.map((run) => ({ ...run, key: runs.keyForRunId(run.run_id) })),
          cancellable: ACTIVE_STATES.includes(task.state),
        });
      }
      if (sub === "patch" && method === "GET") {
        const patch = store.readPatch(task.id);
        if (patch === null) throw new HttpError(404, "no patch for this task yet");
        return send(response, 200, patch);
      }
      if (sub === "action" && method === "POST") {
        if (body.action === "cancel") await factory.cancelTask(task.id);
        else if (body.action === "undo") await factory.undo(task.id);
        else factory.act(task.id, body.action, body);
        return send(response, 200, store.getTask(task.id));
      }
    }

    if (head === "schedules") {
      if (!id && method === "GET") return send(response, 200, { schedules: factory.schedules() });
      if (id && !sub && method === "POST") {
        factory.updateSchedule(id, body);
        return send(response, 200, { schedules: factory.schedules() });
      }
      if (id && sub === "run" && method === "POST") {
        const schedule = factory.schedules().find((entry) => entry.id === id);
        if (!schedule) throw new HttpError(404, `unknown schedule: ${id}`);
        const run = await factory.runSchedule(schedule, "human");
        return send(response, 202, { run_id: run.run_id });
      }
    }

    if (head === "extensions") {
      // Every change here is a commit through the validated save path.
      const commit = async (list, message, remove = []) => {
        const run = await factory.saveFiles(list.map((file) => ({ path: checkPath(file.path), content: file.content })), message, remove.map(checkPath));
        return send(response, 202, { run_id: run.run_id });
      };
      if (!id && method === "GET") {
        return send(response, 200, { steps: STEPS, skills: extensions.skills(), servers: extensions.servers(), isolation: config.isolation });
      }
      if (id === "skills" && method === "POST") {
        if (!sub) return commit(extensions.newSkill(body), `Add the ${body.name} skill`);
        if (sub === "fetch" && !rest.length) {
          return send(response, 200, await extensions.fetchGithubSkill(body, config.env.GITHUB_TOKEN ?? ""));
        }
        if (sub === "install" && !rest.length) return commit(extensions.installSkill(body), `Add the ${body.name} skill${body.source ? ` from ${String(body.source).slice(0, 120)}` : ""}`);
        if (rest[0] === "stages") return commit(extensions.assignSkill(sub, body.stages), `Change which steps use the ${sub} skill`);
        if (rest[0] === "remove") {
          const change = extensions.removeSkill(sub);
          return commit(change.files, `Remove the ${sub} skill`, change.remove);
        }
      }
      if (id === "servers" && method === "POST") {
        if (!sub) return commit(extensions.saveServer(body.name, body), `Set up the ${body.name} tool server`);
        if (rest[0] === "remove") return commit(extensions.removeServer(sub), `Remove the ${sub} tool server`);
        if (rest[0] === "stages") {
          const current = extensions.registry()[sub];
          if (!current) throw new HttpError(404, `no such server: ${sub}`);
          return commit(extensions.saveServer(sub, { ...current, stages: body.stages }), `Change which steps use the ${sub} tool server`);
        }
      }
    }

    if (head === "connectors") {
      if (!id && method === "GET") return send(response, 200, { connectors: factory.connectors() });
      if (id && !sub && method === "POST") {
        factory.updateConnector(id, body);
        return send(response, 200, { connectors: factory.connectors() });
      }
      if (id && sub === "run" && method === "POST") {
        const connector = factory.connectors().find((entry) => entry.id === id);
        if (!connector) throw new HttpError(404, `unknown connector: ${id}`);
        const run = await factory.runConnector(connector, "human");
        return send(response, 202, { run_id: run.run_id });
      }
    }

    if (head === "runs") {
      if (!id && method === "GET") {
        const limit = Math.min(200, Number(url.searchParams.get("limit")) || 50);
        const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
        return send(response, 200, runs.list({ limit, offset }));
      }
      if (id === "by-id" && sub && method === "GET") {
        const key = runs.keyForRunId(sub);
        if (!key) throw new HttpError(404, "run not on disk yet");
        return send(response, 200, { key });
      }
      if (id && !sub && method === "GET") {
        const detail = runs.detail(id);
        if (!detail) throw new HttpError(404, "no such run");
        const active = store.meta.active.find((entry) => entry.run_id === detail.run_id);
        return send(response, 200, { ...detail, cancellable: Boolean(active), graphable: Boolean(resolveSource(config, detail.source)) });
      }
      if (id && sub === "steps" && rest.length === 2 && method === "GET") {
        const output = runs.stepOutput(id, rest[0], rest[1]);
        if (!output) throw new HttpError(404, "no such step output");
        return send(response, 200, output);
      }
      if (id && sub === "artifacts" && rest.length && method === "GET") {
        const found = runs.artifactFile(id, rest.join("/"));
        if (!found) throw new HttpError(404, "no such artifact");
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": found.size,
          "content-disposition": `attachment; filename="${rest.at(-1).replace(/[^\w.-]/g, "_")}"`,
          "x-content-type-options": "nosniff",
        });
        return runs.stream(found.file).pipe(response);
      }
      if (id && sub === "cancel" && method === "POST") {
        const detail = runs.summarize(id);
        if (!detail) throw new HttpError(404, "no such run");
        const active = store.meta.active.find((entry) => entry.run_id === detail.run_id);
        await workers.byRole(active?.role ?? "agent").cancel(detail.run_id);
        return send(response, 202, { ok: true });
      }
    }

    if (head === "defs" && method === "GET") return send(response, 200, { defs: await workers.host.defs() });

    if (head === "graph" && method === "GET") {
      const source = url.searchParams.get("source") ?? "factory.jh";
      const file = resolveSource(config, source);
      if (!file) throw new HttpError(404, `cannot find ${source} to graph`);
      try {
        const graph = await graphOf(config, { file, def: url.searchParams.get("def") ?? "main", depth: url.searchParams.get("depth") ?? "2", head: repo.head() });
        return send(response, 200, graph);
      } catch (error) {
        throw new HttpError(422, error.message);
      }
    }

    throw new HttpError(404, "no such endpoint");
  }

  function serveStatic(response, url) {
    if (url.pathname === "/vendor/mermaid.min.js") {
      if (!vendor.mermaid) return send(response, 404, "mermaid is not vendored");
      response.writeHead(200, { "content-type": TYPES[".js"], "cache-control": "public, max-age=86400" });
      return createReadStream(vendor.mermaid).pipe(response);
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
    createReadStream(file).pipe(response);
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
      const code = error instanceof HttpError ? error.status : error instanceof ActionError ? 409 : error instanceof FileError || error instanceof ExtensionError ? 400 : 500;
      if (code === 500) console.error(error);
      if (!response.headersSent) send(response, code, { error: error.message });
      else response.end();
    }
  };
}
