// How `jaiph-factory restart` and `stop` find the running launcher.
//
// The supervisor (bin/factory, when it is not itself the supervised child)
// writes launcher.json in the state directory: its pid, a token, and the
// path of a Unix socket. The socket lives on a short path, not in the state
// directory: macOS rejects a socket path longer than 104 bytes, and a
// checkout under a home directory is often deeper than that. The commands
// connect and send one message. They never signal a pid. A dead pid, or a
// live pid that does not answer with this file's token, is not this
// launcher: the file is removed and nothing is signalled.
//
// A relative start is still this launcher. `npm start` runs `node bin/factory`,
// AGENT.md runs `node bin/factory`, and `./bin/factory` is the same file.
// The socket token is what proves it; the command check stops a lookalike
// from being treated as proof on its own.

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

// sockaddr_un.sun_path on macOS is 104 bytes including the trailing NUL.
export const SOCKET_PATH_MAX = 103;
const MARKER = "ship-restart.json";
const COMMIT = /^[0-9a-f]{7,64}$/;

export function recordPath(stateDir) {
  return join(stateDir, "launcher.json");
}

export function socketPathFor(stateDir) {
  const name = `jf${createHash("sha256").update(resolve(stateDir)).digest("hex").slice(0, 10)}`;
  const candidates = [join(tmpdir(), name, "s"), join("/tmp", name, "s")];
  for (const candidate of candidates) {
    if (Buffer.byteLength(candidate) <= SOCKET_PATH_MAX) return candidate;
  }
  throw new Error("could not place the launcher socket on a short path");
}

function ownedSocketDir(socket) {
  const dir = dirname(socket);
  return /^jf[0-9a-f]{10}$/.test(basename(dir)) ? dir : "";
}

// FACTORY_LAUNCHED marks a child of this launcher, the only supervisor that
// can apply an update and roll it back; FACTORY_SUPERVISED=1 alone may be
// systemd or a container.
export function childEnv(env, supervised = "1") {
  return { ...env, FACTORY_SUPERVISED: supervised, FACTORY_LAUNCHED: supervised };
}

// A hash of the environment the child is given. The values never leave
// this process; the file stores only the hash, so a restart can be checked
// without copying credentials into the state directory.
export function envStamp(env) {
  const hash = createHash("sha256");
  for (const key of Object.keys(env).sort()) hash.update(key).update("\0").update(String(env[key] ?? "")).update("\0");
  return hash.digest("hex");
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// The command line of `pid`, portably. `ps` works on macOS and Linux;
// this process can answer from its own argv. macOS has no proc filesystem.
export function processCommand(pid) {
  if (Number(pid) === process.pid) return [process.execPath, ...process.argv.slice(1)].join(" ");
  try {
    return execFileSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return "";
  }
}

// "self" when the command is this checkout's launcher, including the
// relative forms used to start it. "other" for anything else.
export function classifyLauncher(command, script) {
  const text = String(command ?? "").trim();
  if (!text) return "other";
  const abs = script ? resolve(script) : "";
  if (abs && text.includes(abs)) return "self";
  const tokens = text.split(/\s+/);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const base = token.split("/").pop();
    if (base === "npm" && (tokens[index + 1] === "start" || (tokens[index + 1] === "run" && tokens[index + 2] === "start"))) return "self";
    if (base === "jaiph-factory") return "self";
    if (token === "bin/factory" || token === "./bin/factory") return "self";
  }
  return "other";
}

function loadRecord(stateDir) {
  const file = recordPath(stateDir);
  let value;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") unlinkQuiet(file);
    return null;
  }
  if (!value || typeof value.pid !== "number" || typeof value.token !== "string" || typeof value.socket !== "string" || typeof value.script !== "string") {
    unlinkQuiet(file);
    return null;
  }
  return value;
}

function unlinkQuiet(file) {
  try {
    unlinkSync(file);
  } catch {
    // Already gone.
  }
}

// Removes a lock that is not a live launcher. The socket directory is only
// removed when its name is one this module created, never the temp dir itself.
export function forgetLauncher(stateDir, record = loadRecord(stateDir)) {
  unlinkQuiet(recordPath(stateDir));
  if (!record?.socket) return;
  const dir = ownedSocketDir(record.socket);
  if (dir) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Already gone.
    }
    return;
  }
  unlinkQuiet(record.socket);
}

function contact(record, op, commit = "") {
  return new Promise((resolve) => {
    let socket;
    try {
      socket = createConnection(record.socket);
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 2000);
    let buf = "";
    socket.on("data", (chunk) => { buf += chunk; });
    socket.on("error", () => finish(false));
    socket.on("close", () => {
      try {
        finish(JSON.parse(buf).ok === true);
      } catch {
        finish(false);
      }
    });
    socket.end(`${JSON.stringify({ token: record.token, op, commit: String(commit || "") })}\n`);
  });
}

function attach(server, token, onRequest) {
  server.on("connection", (socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk;
      const end = buf.indexOf("\n");
      if (end < 0) return;
      let message;
      try {
        message = JSON.parse(buf.slice(0, end));
      } catch {
        socket.end("{}\n");
        return;
      }
      const op = message?.op;
      if (!message || message.token !== token || (op !== "ping" && op !== "restart" && op !== "stop")) {
        socket.end(`${JSON.stringify({ ok: false })}\n`);
        return;
      }
      // Answer first. Restart and stop return at once; they do not wait
      // for the factory to finish exiting.
      socket.end(`${JSON.stringify({ ok: true })}\n`);
      if (op !== "ping") onRequest(op, String(message.commit || ""));
    });
  });
}

function listen(socketPath) {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(socketPath, () => {
      try {
        chmodSync(socketPath, 0o600);
      } catch {
        // The directory is already private to this user.
      }
      resolvePromise(server);
    });
  });
}

// Binds the socket and writes the pid file. `already` means a live launcher
// answered and this process did not take its place.
export async function openLauncher({ stateDir, script, onRequest }) {
  mkdirSync(stateDir, { recursive: true });
  const existing = loadRecord(stateDir);
  if (existing && pidAlive(existing.pid) && await contact(existing, "ping")) return { already: true };
  if (existing) forgetLauncher(stateDir, existing);
  const socket = socketPathFor(stateDir);
  const dir = dirname(socket);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  unlinkQuiet(socket);
  const token = randomBytes(16).toString("hex");
  const server = await listen(socket);
  const record = { pid: process.pid, token, socket, script: resolve(script), envStamp: "" };
  writeFileSync(recordPath(stateDir), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  attach(server, token, onRequest);
  let holding = true;
  const release = () => {
    process.removeListener("exit", release);
    if (!holding) return;
    holding = false;
    server.close();
    forgetLauncher(stateDir, record);
  };
  process.on("exit", release);
  return { already: false, release, socket };
}

export function noteChildEnv(stateDir, env) {
  const record = loadRecord(stateDir);
  if (!record) return "";
  record.envStamp = envStamp(env);
  writeFileSync(recordPath(stateDir), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  return record.envStamp;
}

// Sends restart or stop. Returns as soon as the launcher accepts, or
// reports that nothing is running. Does not signal the pid.
export async function requestLauncher(stateDir, op, { commit = "" } = {}) {
  const none = { ok: false, message: "no factory is running" };
  if (op !== "restart" && op !== "stop") return none;
  const record = loadRecord(stateDir);
  if (!record) return none;
  if (!pidAlive(record.pid)) {
    forgetLauncher(stateDir, record);
    return none;
  }
  // Ask the socket before deciding the pid is stale. A relative start is
  // this launcher and answers here; deleting the file first would stop it.
  if (await contact(record, op, commit)) {
    return { ok: true, message: op === "restart" ? "restart requested" : "stop requested" };
  }
  forgetLauncher(stateDir, record);
  return none;
}

export function writeRestartMarker(stateDir, commit) {
  const value = String(commit ?? "").toLowerCase();
  if (!COMMIT.test(value)) return;
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, MARKER), `${JSON.stringify({ commit: value })}\n`, { mode: 0o600 });
}

export function clearRestartMarker(stateDir) {
  unlinkQuiet(join(stateDir, MARKER));
}

// The commit a restart asked to record, then the file is gone. Empty when
// there was no marker, so an ordinary restart shows nothing extra.
export function takeRestartMarker(stateDir) {
  let commit = "";
  try {
    commit = String(JSON.parse(readFileSync(join(stateDir, MARKER), "utf8")).commit ?? "").toLowerCase();
  } catch {
    commit = "";
  }
  clearRestartMarker(stateDir);
  return COMMIT.test(commit) ? commit : "";
}
