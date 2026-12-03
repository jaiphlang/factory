// A stand-in for ssh and ssh-keyscan, for the remote worker tests. Each call
// is appended to calls.jsonl in its directory: the program, its arguments,
// its environment and, for the worker, what it read on stdin. state.json
// says how the "host" behaves:
//   host: "up" | "down"   down: every ssh and ssh-keyscan fails to connect
//   key: the host key (base64) ssh-keyscan prints
//   image: whether `docker image inspect` finds the image
//   jaiph: whether `command -v jaiph` finds jaiph
//   runs: { <run id>: { run, events: [..], artifacts: { <path>: text } } },
//         what the worker's API answers for /runs/<id>, its /events,
//         /artifacts and /artifacts/<path>; read again on every request
// A tunnel (-L) listens on its local port and answers the worker API itself:
// /healthz, /defs and the runs above. A copy to the host (the mirror, the
// handoff files) is saved as copy-<n>.tar and recorded with its target and mode. A worker command reads its environment from stdin up
// to a blank line, says it is listening, and runs until stdin closes.

import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = String.raw`#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const http = require("http");
const dir = __dirname;
const state = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
const name = path.basename(process.argv[1]);
const argv = process.argv.slice(2);
const record = (extra = {}) => fs.appendFileSync(path.join(dir, "calls.jsonl"), JSON.stringify({ name, argv, env: process.env, pid: process.pid, ...extra }) + "\n");
const fail = (code, text) => { record({ failed: text }); process.stderr.write(text + "\n"); process.exit(code); };

if (name === "ssh-keyscan") {
  if (state.host === "down") fail(1, "box: Connection refused");
  const port = argv[argv.indexOf("-p") + 1];
  const host = argv.at(-1);
  record();
  process.stdout.write("# " + host + ":" + port + " SSH-2.0-fake\n" + (port === "22" ? host : "[" + host + "]:" + port) + " ssh-ed25519 " + state.key + "\n");
  process.exit(0);
}
if (state.host === "down") fail(255, "ssh: connect to host box port 22: Connection refused");
const forward = argv.indexOf("-L");
if (forward >= 0) {
  record({ tunnel: true });
  const local = Number(argv[forward + 1].split(":")[1]);
  http.createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/healthz") return response.end(JSON.stringify({ ok: true }));
    if (request.url === "/defs") return response.end(JSON.stringify({ defs: [] }));
    const found = /^\/runs\/([^/]+)(?:\/(events|artifacts)(?:\/(.+))?)?$/.exec(request.url);
    const runs = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")).runs || {};
    const hosted = found && runs[decodeURIComponent(found[1])];
    if (hosted) {
      if (!found[2]) return response.end(JSON.stringify(hosted.run));
      if (found[2] === "events") {
        response.setHeader("content-type", "application/x-ndjson");
        return response.end(hosted.events.map((event) => JSON.stringify(event) + "\n").join("") + (hosted.partial || ""));
      }
      const files = hosted.artifacts || {};
      if (!found[3]) return response.end(JSON.stringify({ artifacts: Object.keys(files).map((name) => ({ path: name, size: Buffer.byteLength(files[name]) })) }));
      const name = decodeURIComponent(found[3]);
      if (name in files) { response.setHeader("content-type", "application/octet-stream"); return response.end(files[name]); }
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: { message: "not here" } }));
  }).listen(local, "127.0.0.1");
  process.on("SIGTERM", () => process.exit(0));
} else {
  const remote = argv.at(-1);
  if (remote.includes("'image' 'inspect'")) {
    if (!state.image) fail(1, "Error: No such image: " + remote.split("'").at(-2));
    record();
    process.stdout.write("sha256:abc\n");
    process.exit(0);
  }
  if (remote.includes("jaiph-factory-home")) {
    record();
    process.stdout.write("/home/build/.jaiph-factory/" + remote.split("'").at(-2));
    process.exit(0);
  }
  if (remote.includes("jaiph-factory-prune")) {
    const words = remote.split("'").filter((_, index) => index % 2 === 1);
    record({ prune: true, root: words[4], keep: words.slice(5) });
    process.exit(0);
  }
  if (remote.includes("jaiph-factory-copy")) {
    const words = remote.split("'");
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => {
      const bytes = Buffer.concat(chunks);
      if (state.copy === "fail") fail(1, "tar: short read");
      const count = fs.readdirSync(dir).filter((name) => name.startsWith("copy-")).length;
      fs.writeFileSync(path.join(dir, "copy-" + count + ".tar"), bytes);
      record({ copy: true, target: words.at(-4), mode: words.at(-2), file: "copy-" + count + ".tar", bytes: bytes.length });
      process.exit(0);
    });
    return;
  }
  if (remote.includes("command -v")) {
    if (!state.jaiph) fail(127, "");
    record();
    process.exit(0);
  }
  if (remote.includes("'docker' 'ps'") || remote.includes("'docker' 'stop'")) { record(); process.exit(0); }
  if (remote.includes("'docker' 'exec'")) {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => {
      const bytes = Buffer.concat(chunks);
      const count = fs.readdirSync(dir).filter((entry) => entry.startsWith("copy-")).length;
      const file = bytes.length ? "copy-" + count + ".tar" : "";
      if (file) fs.writeFileSync(path.join(dir, file), bytes);
      record({ exec: true, remote, bytes: bytes.length, file });
      process.exit(0);
    });
    return;
  }
  let input = "";
  let started = false;
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    input += chunk;
    if (!started && input.includes("\n\n")) {
      started = true;
      record({ worker: true, input: input.slice(0, input.indexOf("\n\n") + 1) });
      process.stderr.write("jaiph serve listening on http://127.0.0.1:5247 (fake)\n");
    }
  });
  process.stdin.on("end", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
}
`;

// A directory with ssh and ssh-keyscan stand-ins; returns helpers to set
// the host's state and read the calls.
export function fakeSsh(state = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fake-ssh-"));
  for (const name of ["ssh", "ssh-keyscan"]) {
    writeFileSync(join(dir, name), SCRIPT);
    chmodSync(join(dir, name), 0o755);
  }
  const key = Buffer.from("fake host key for the remote worker tests").toString("base64");
  const set = (change) => {
    Object.assign(current, change);
    writeFileSync(join(dir, "state.json"), JSON.stringify(current));
  };
  const current = { host: "up", key, image: true, jaiph: true };
  set(state);
  const calls = () => {
    try {
      return readFileSync(join(dir, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  return { dir, set, calls, key, ssh: join(dir, "ssh"), keyscan: join(dir, "ssh-keyscan") };
}

export const until = async (check, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((done) => setTimeout(done, 25));
  }
};
