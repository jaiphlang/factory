// The remote worker's pinned host key: <state>/worker-ssh/known_hosts, the
// only known_hosts file its ssh reads. Nothing is trusted by itself. When the
// host's key is not pinned, ssh-keyscan reads it and the key is offered: the
// owner compares its fingerprint in Settings and accepts it, which writes
// that one line to the file. A key that changed later is offered the same way.

import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { fingerprint, hostName, knownName } from "./ssh-args.mjs";

// The key type shown first when the host has several.
const PREFERRED = ["ssh-ed25519", "ecdsa-sha2-nistp256", "rsa-sha2-512", "ssh-rsa"];

export class HostKeys {
  constructor(config) {
    this.dir = join(config.stateDir, "worker-ssh");
    this.file = join(this.dir, "known_hosts");
    // The key on offer: { name, line, fingerprint } for one host and port.
    this.offer = null;
  }

  // Makes the pinned file exist (empty until a key is accepted), owner-only.
  ensure() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!existsSync(this.file)) writeFileSync(this.file, "", { mode: 0o600 });
  }

  lines() {
    try {
      return readFileSync(this.file, "utf8").split("\n").filter((line) => line.trim() && !line.startsWith("#"));
    } catch {
      return [];
    }
  }

  // The fingerprint pinned for `name` (a knownName), or "".
  pinned(name) {
    const line = this.lines().find((entry) => entry.split(/\s+/)[0].split(",").includes(name));
    return line ? fingerprint(line) : "";
  }

  // Reads the host's keys with ssh-keyscan and offers the preferred one.
  // Returns the offered fingerprint; throws with a plain reason when the
  // host gives no key.
  async scan(program, env, host, port) {
    const name = knownName(host, port);
    const result = await new Promise((done) => {
      execFile(program, ["-T", "10", "-p", String(port), "--", hostName(host)], { env, timeout: 30000 }, (error, stdout, stderr) =>
        done({ ok: !error, missing: error?.code === "ENOENT", stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }));
    });
    if (result.missing) throw Object.assign(new Error(`ssh-keyscan is not installed on this machine, so the host key of ${hostName(host)} cannot be read. Install the OpenSSH client.`), { reason: "ssh" });
    const keys = result.stdout.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"))
      .map((line) => line.split(/\s+/)).filter((parts) => parts.length >= 3)
      .map(([, type, key]) => ({ type, line: `${name} ${type} ${key}` }));
    keys.sort((a, b) => rank(a.type) - rank(b.type));
    if (!keys.length) {
      this.offer = null;
      const why = result.stderr.split("\n").map((line) => line.trim()).find((line) => line && !line.startsWith("#")) ?? "";
      throw Object.assign(new Error(`Cannot reach ${host} to read its host key${why ? ` (${why})` : ""}. Check worker_host in factory.json and that the host is up.`), { reason: "unreachable" });
    }
    this.offer = { name, line: keys[0].line, fingerprint: fingerprint(keys[0].line) };
    return this.offer.fingerprint;
  }

  // The fingerprint on offer for `name`, or "".
  offered(name) {
    return this.offer?.name === name ? this.offer.fingerprint : "";
  }

  // Pins the offered key when `print` is its fingerprint. Lines for other
  // hosts are dropped: there is one worker host.
  accept(print) {
    if (!this.offer || !print || this.offer.fingerprint !== print) throw new Error("That host key is no longer on offer. Reload Settings and compare the fingerprint again.");
    this.ensure();
    writeFileSync(this.file, `${this.offer.line}\n`, { mode: 0o600 });
    chmodSync(this.file, 0o600);
    const accepted = this.offer;
    this.offer = null;
    return accepted;
  }
}

function rank(type) {
  const index = PREFERRED.indexOf(type);
  return index < 0 ? PREFERRED.length : index;
}
