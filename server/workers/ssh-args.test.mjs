// The ssh command lines of a remote worker: the safe options on every ssh,
// the tunnel's one forward, and worker_ssh refusing anything that can run a
// command or forward a connection, in any case or spelling.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { commandArgs, fingerprint, knownName, quote, remoteCommand, sshPort, tunnelArgs, validateWorkerHost, validateWorkerSsh } from "./ssh-args.mjs";

const SAFE = ["BatchMode=yes", "ControlMaster=no", "ControlPath=none", "ForwardAgent=no", "ForwardX11=no", "StrictHostKeyChecking=yes", "UserKnownHostsFile=/state/worker-ssh/known_hosts", "GlobalKnownHostsFile=/dev/null"];
const options = (args) => args.filter((arg, index) => args[index - 1] === "-o");

test("a command gets every safe option, no forwarding, and the user's config ignored", () => {
  const args = commandArgs("/state/worker-ssh/known_hosts", ["-p", "2222"], "build@box", "'true'");
  assert.deepEqual(args.slice(0, 2), ["-F", "/dev/null"]);
  for (const option of [...SAFE, "ClearAllForwardings=yes"]) assert.ok(options(args).includes(option), option);
  assert.ok(!args.some((arg) => /^-[LRDWw]$/.test(arg)));
  assert.deepEqual(args.slice(-4), ["-p", "2222", "build@box", "'true'"]);
  // ssh keeps the first value: the safe options come before worker_ssh.
  assert.ok(args.indexOf("-p") > args.lastIndexOf("GlobalKnownHostsFile=/dev/null"));
});

test("the tunnel has exactly its one -L and no ClearAllForwardings, which would drop it", () => {
  const args = tunnelArgs("/state/worker-ssh/known_hosts", [], "build@box", 40001, 40002);
  for (const option of SAFE) assert.ok(options(args).includes(option), option);
  assert.ok(!options(args).some((option) => /clearallforwardings/i.test(option)));
  assert.equal(args.filter((arg) => arg === "-L").length, 1);
  assert.equal(args[args.indexOf("-L") + 1], "127.0.0.1:40001:127.0.0.1:40002");
  assert.ok(args.includes("-N") && options(args).includes("ExitOnForwardFailure=yes"));
  assert.equal(args.at(-1), "build@box");
});

test("worker_ssh refuses commands and forwards in any case or spelling", () => {
  const refused = [
    ["-o", "ProxyCommand=nc %h %p"], ["-oProxyCommand=nc %h %p"], ["-o", "proxycommand nc %h %p"], ["-o", "PROXYCOMMAND=x"],
    ["-o", "  ProxyCommand   x"], ["-o", "\"ProxyCommand\"=x"], ["-o", "ProxyJump=jump"], ["-oproxyjump jump"], ["-J", "jump"], ["-Jjump"],
    ["-o", "LocalCommand=touch /tmp/x"], ["-o", "localcommand touch"], ["-o", "PermitLocalCommand=yes"], ["-oPermitLocalCommand yes"],
    ["-L", "8080:localhost:80"], ["-L8080:localhost:80"], ["-R", "9000:localhost:22"], ["-D", "1080"], ["-W", "host:22"], ["-w", "0:0"],
    ["-o", "LocalForward=8080 localhost:80"], ["-o", "RemoteForward 9 x:1"], ["-o", "DynamicForward=1080"], ["-o", "ClearAllForwardings=no"],
    ["-o", "KnownHostsCommand=x"], ["-o", "Include=/tmp/evil"], ["-o", "StrictHostKeyChecking=no"], ["-o", "UserKnownHostsFile=/tmp/k"],
    ["-F", "/tmp/config"], ["-A"], ["-X"], ["-S", "/tmp/sock"], ["-M"], ["--"], ["otherhost"], ["-o", "Hostname=evil"], ["-4C"], ["-p", "-oProxyCommand=x"],
  ];
  for (const list of refused) assert.throws(() => validateWorkerSsh(list), /worker_ssh/, JSON.stringify(list));
  for (const list of [["-o", "ProxyCommand=x"], ["-oProxyJump=j"], ["-o", "LocalCommand x"], ["-o", "PermitLocalCommand=yes"]]) {
    assert.throws(() => validateWorkerSsh(list), /(ProxyCommand|ProxyJump|LocalCommand|PermitLocalCommand)/, JSON.stringify(list));
  }
  assert.throws(() => validateWorkerSsh("-p 2222"), /list of ssh arguments/);
  assert.throws(() => validateWorkerSsh(["-o", "Port=22\nProxyCommand=x"]), /line breaks/);
});

test("worker_ssh keeps allowed options, split into separate arguments", () => {
  assert.deepEqual(validateWorkerSsh(undefined), []);
  assert.deepEqual(validateWorkerSsh(["-p2222", "-i", "~/.ssh/build", "-o", "ServerAliveInterval=30", "-4"]), ["-p", "2222", "-i", "~/.ssh/build", "-o", "ServerAliveInterval=30", "-4"]);
  assert.equal(sshPort(validateWorkerSsh(["-p", "2222", "-o", "Port=22"])), 2222);
  assert.equal(sshPort(validateWorkerSsh(["-o", "port 2200"])), 2200);
  assert.equal(sshPort([]), 22);
  assert.throws(() => sshPort(validateWorkerSsh(["-p", "ssh"])), /not a port number/);
});

test("worker_host is one user@host argument and never an option", () => {
  for (const host of ["box", "build@box", "build@10.0.0.7", "build@box.example.com", "u@[fe80::1]"]) assert.equal(validateWorkerHost(host), host);
  for (const host of ["", "-oProxyCommand=x", "build@-box", "build@box x", "box;rm", "a@b@c", "build@box\n"]) assert.throws(() => validateWorkerHost(host), /worker_host/, host);
  assert.equal(knownName("build@box", 22), "box");
  assert.equal(knownName("build@box", 2222), "[box]:2222");
});

test("each remote word is quoted for the host's shell", () => {
  const words = ["printf", "%s|", "it's", "$HOME", "a b", "`id`", "; rm -rf /"];
  const out = execFileSync("sh", ["-c", remoteCommand(words)], { encoding: "utf8" });
  assert.equal(out, "it's|$HOME|a b|`id`|; rm -rf /|");
  assert.equal(quote("x'y"), "'x'\\''y'");
});

test("a fingerprint is ssh's SHA256 form of the key", () => {
  const key = Buffer.from("not a real key").toString("base64");
  assert.match(fingerprint(`box ssh-ed25519 ${key}`), /^SHA256:[A-Za-z0-9+/]{43}$/);
  assert.equal(fingerprint("garbage"), "");
});
