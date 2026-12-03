// A connector (server/workers/connector.mjs) with nothing behind it: one
// in-memory serve on loopback that knows the runs it is given. Tests use it
// to drive the factory's own code without Docker or ssh.

import { createServer } from "node:http";

export class FakeConnector {
  constructor({ token = "fake-token" } = {}) {
    this.token = token;
    this.facts = { keepsRuns: true, deletesRuns: true, needsHostKey: false, survivesFactoryRestart: false, sharesRunsDirectory: false, overNetwork: false, freshOnChange: false };
    // Run id -> { run, events, artifacts: { path: text } }, and what was asked.
    this.runs = new Map();
    this.calls = [];
    this.server = null;
    this.stops = [];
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
      const run = { run_id: req.headers["idempotency-key"], status: "running" };
      this.runs.set(run.run_id, { run, events: [], artifacts: {} });
      return json(200, run);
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
