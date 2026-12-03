// A connector (server/workers/connector.mjs) with nothing behind it: one
// in-memory serve on loopback that knows the runs it is given. Tests use it
// to drive the factory's own code without Docker or ssh.

import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

export class FakeConnector {
  constructor({ token = "fake-token" } = {}) {
    this.token = token;
    this.facts = { keepsRuns: true, deletesRuns: true, needsHostKey: false, survivesFactoryRestart: false, sharesRunsDirectory: false, overNetwork: false, freshOnChange: false };
    // Run id -> { run, events, artifacts: { path: text } }, and what was asked.
    this.runs = new Map();
    this.calls = [];
    this.bodies = [];
    this.puts = [];
    this.removes = [];
    this.server = null;
    this.stops = [];
    // What a run would read at /handoff: the files put copied in.
    this.root = mkdtempSync(join(tmpdir(), "fake-handoff-"));
  }

  async beforeRun() {}

  // mode "overlay" adds files and deletes none. "replace" starts empty.
  async put(name, dir, mode = "replace") {
    this.puts.push({ name, dir, mode });
    const dest = join(this.root, name);
    if (mode !== "overlay") rmSync(dest, { recursive: true, force: true });
    if (existsSync(dir)) cpSync(dir, dest, { recursive: true, force: true });
    else if (mode !== "overlay" || !existsSync(dest)) mkdirSync(dest, { recursive: true });
  }

  async remove(name) {
    this.removes.push(name);
    rmSync(join(this.root, name), { recursive: true, force: true });
  }

  async start() {
    this.server = createServer((req, res) => this.answer(req, res));
    await new Promise((done) => this.server.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${this.server.address().port}`;
    return { url: this.url, token: this.token, label: "fake worker" };
  }

  async stop({ drain = false } = {}) {
    this.stops.push({ drain });
    await new Promise((done) => (this.server ? this.server.close(done) : done()));
    this.server = null;
    rmSync(this.root, { recursive: true, force: true });
  }

  health() {
    return this.server ? { up: true } : { up: false, reason: "The fake worker is stopped.", retryAt: 0 };
  }

  info() {
    return null;
  }

  answer(req, res) {
    this.calls.push(`${req.method} ${req.url}`);
    if (req.headers.authorization !== `Bearer ${this.token}`) return res.writeHead(401).end();
    const json = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const post = /^\/(\w+)$/.exec(req.url);
    if (req.method === "POST" && post) {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        this.bodies.push(Buffer.concat(chunks).toString("utf8"));
        const run = { run_id: req.headers["idempotency-key"], status: "running" };
        this.runs.set(run.run_id, { run, events: [], artifacts: {} });
        json(200, run);
      });
      return;
    }
    const found = /^\/runs\/([^/]+)(\/events|\/artifacts(?:\/(.+))?)?$/.exec(req.url);
    const hosted = found && this.runs.get(found[1]);
    if (!hosted) return res.writeHead(404).end();
    if (req.method === "DELETE") return this.runs.delete(found[1]) && res.writeHead(204).end();
    if (!found[2]) return json(200, hosted.run);
    if (found[2] === "/events") return res.writeHead(200, { "content-type": "application/x-ndjson" }).end(hosted.events.map((event) => JSON.stringify(event)).join("\n") + "\n");
    if (!found[3]) return json(200, { artifacts: Object.entries(hosted.artifacts).map(([path, text]) => ({ path, size: text.length })) });
    return res.writeHead(200).end(hosted.artifacts[found[3]]);
  }
}
