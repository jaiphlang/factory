// The ssh tunnel from a local port to the remote worker's API. It counts as
// open once the local port accepts a connection, not after a fixed wait. A
// tunnel that drops while the worker still runs is opened again, after 5 s,
// then 10, 20, 40 and at most every 60 s, until it holds or the worker stops.

import { spawn } from "node:child_process";
import { createConnection, createServer } from "node:net";

import { traceKill } from "../core/kill-trace.mjs";

export const OPEN_TIMEOUT_MS = 15000;

// A port free on this machine's loopback now.
export function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

function accepts(port) {
  return new Promise((done) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      done(true);
    });
    socket.once("error", () => done(false));
  });
}

// Waits until 127.0.0.1:`port` accepts a connection. Fails after
// `timeout` ms, or as soon as `gone()` says the process behind it exited.
export async function waitForPort(port, { timeout = OPEN_TIMEOUT_MS, gone = () => "" } = {}) {
  const until = Date.now() + timeout;
  for (;;) {
    const why = gone();
    if (why) throw new Error(why);
    if (await accepts(port)) return;
    if (Date.now() >= until) throw new Error(`the ssh tunnel did not open local port ${port} within ${Math.round(timeout / 1000)} s`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

export class Tunnel {
  // `keep()` says whether the worker still wants the tunnel.
  constructor({ program, args, env, port, log = () => {}, keep = () => true, backoff = { first: 5000, max: 60000 }, timeout = OPEN_TIMEOUT_MS }) {
    Object.assign(this, { program, args, env, port, log, keep, backoff, timeout });
    this.child = null;
    this.closed = false;
    this.drops = 0;
    this.timer = null;
    this.lines = [];
  }

  async open() {
    const child = spawn(this.program, this.args, { env: this.env, stdio: ["ignore", "ignore", "pipe"] });
    this.child = child;
    let exited = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.lines.push(...chunk.split("\n").filter((line) => line.trim()));
      this.lines.splice(0, Math.max(0, this.lines.length - 20));
    });
    child.on("error", (error) => {
      exited = error.code === "ENOENT" ? `${this.program} is not installed on this machine` : error.message;
    });
    child.on("exit", (code) => {
      exited ||= `the ssh tunnel exited with code ${code}${this.lines.length ? `: ${this.lines.at(-1)}` : ""}`;
      if (this.child === child) this.child = null;
      this.dropped();
    });
    try {
      await waitForPort(this.port, { timeout: this.timeout, gone: () => exited });
    } catch (error) {
      if (this.child === child) this.child = null;
      this.send(child, "tunnel.open failed");
      throw error;
    }
    this.drops = 0;
  }

  send(child, caller) {
    if (child.pid) traceKill(this.log, caller, child.pid, "SIGTERM");
    child.kill("SIGTERM");
  }

  // The tunnel exited: open it again while the worker runs.
  dropped() {
    if (this.closed || this.child || !this.keep()) return;
    this.drops += 1;
    const delay = Math.min(this.backoff.max, this.backoff.first * 2 ** (this.drops - 1));
    this.log(`the ssh tunnel to the agent worker dropped; opening it again in ${Math.round(delay / 1000)} s`);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.closed || this.child || !this.keep()) return;
      this.open().then(() => this.log(`the ssh tunnel to the agent worker is open again on port ${this.port}`)).catch(() => {});
    }, delay);
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = null;
    if (this.child) this.send(this.child, "tunnel.close");
    this.child = null;
  }

  get up() {
    return Boolean(this.child) && !this.closed;
  }
}
