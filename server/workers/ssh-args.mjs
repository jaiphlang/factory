// The ssh command lines of a remote agent worker (remote.mjs), as argument
// arrays: nothing here runs a shell on this machine. The user's ~/.ssh/config
// is never read, the host key is checked against the pinned known_hosts in
// the state directory, and nothing is forwarded except the one port the
// tunnel needs. `worker_ssh` from factory.json may add only the options in
// ALLOWED; everything that can run a command or forward a port is refused.

import { createHash } from "node:crypto";

// Options every ssh gets. ssh keeps the first value it sees for an option,
// so these come before anything from worker_ssh.
export function safeOptions(knownHosts) {
  return [
    "-F", "/dev/null",
    "-o", "BatchMode=yes",
    "-o", "ControlMaster=no",
    "-o", "ControlPath=none",
    "-o", "ForwardAgent=no",
    "-o", "ForwardX11=no",
    "-o", "PermitLocalCommand=no",
    "-o", "StrictHostKeyChecking=yes",
    "-o", `UserKnownHostsFile=${knownHosts}`,
    "-o", "GlobalKnownHostsFile=/dev/null",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
  ];
}

// A command on the host: no forwarding at all, no terminal.
export function commandArgs(knownHosts, extra, host, remote) {
  return [...safeOptions(knownHosts), "-o", "ClearAllForwardings=yes", "-T", ...extra, host, remote];
}

// The tunnel: the one -L it needs and nothing else. ClearAllForwardings=yes
// would drop that -L too, so the tunnel alone goes without it.
export function tunnelArgs(knownHosts, extra, host, local, remote) {
  return [...safeOptions(knownHosts), "-o", "ExitOnForwardFailure=yes", "-N", "-T", "-L", `127.0.0.1:${local}:127.0.0.1:${remote}`, ...extra, host];
}

// worker_host: user@host or host. It is one ssh argument, so it may not
// start with "-" or hold anything but a user and a host name or address.
const HOST = /^(?:[A-Za-z0-9._][A-Za-z0-9._-]{0,63}@)?(?:[A-Za-z0-9][A-Za-z0-9.-]{0,252}|\[[0-9A-Fa-f:.]{2,45}\])$/;

export function validateWorkerHost(value) {
  if (typeof value !== "string" || !HOST.test(value)) throw new Error(`worker_host must be host or user@host, with no spaces or options; got "${String(value)}"`);
  return value;
}

// Flags worker_ssh may set, with whether each takes a value.
const FLAGS = { "-p": true, "-i": true, "-l": true, "-c": true, "-m": true, "-4": false, "-6": false, "-C": false };
// -o keywords worker_ssh may set, lower case: ssh reads keywords in any case.
const ALLOWED = [
  "port", "user", "identityfile", "identitiesonly", "connecttimeout", "connectionattempts", "serveraliveinterval", "serveralivecountmax",
  "tcpkeepalive", "compression", "ciphers", "macs", "kexalgorithms", "hostkeyalgorithms", "pubkeyacceptedalgorithms", "pubkeyacceptedkeytypes",
  "preferredauthentications", "addressfamily", "loglevel", "ipqos", "rekeylimit",
];
// Named in the refusal: these run a command or open a forward.
const NAMED = {
  proxycommand: "ProxyCommand", proxyjump: "ProxyJump", localcommand: "LocalCommand", permitlocalcommand: "PermitLocalCommand",
  localforward: "LocalForward", remoteforward: "RemoteForward", dynamicforward: "DynamicForward", tunnel: "Tunnel", tunneldevice: "TunnelDevice",
  forwardagent: "ForwardAgent", forwardx11: "ForwardX11", clearallforwardings: "ClearAllForwardings", knownhostscommand: "KnownHostsCommand",
  include: "Include", match: "Match", controlmaster: "ControlMaster", controlpath: "ControlPath", stricthostkeychecking: "StrictHostKeyChecking",
  userknownhostsfile: "UserKnownHostsFile", globalknownhostsfile: "GlobalKnownHostsFile", batchmode: "BatchMode",
};
const FLAG_NAMES = { "-L": "-L (forwarding)", "-R": "-R (forwarding)", "-D": "-D (forwarding)", "-W": "-W (forwarding)", "-w": "-w (tunnel)", "-J": "-J (ProxyJump)", "-F": "-F (a config file)", "-A": "-A (agent forwarding)", "-X": "-X (X11 forwarding)", "-Y": "-Y (X11 forwarding)", "-M": "-M (connection sharing)", "-S": "-S (connection sharing)", "-o": "-o" };

// The keyword of an -o value: up to the first "=" or space, any case,
// quotes dropped, the way ssh reads it.
function keyword(value) {
  return value.trim().replace(/^["']/, "").split(/[=\s]/)[0].replace(/["']/g, "").toLowerCase();
}

function refuse(what) {
  return new Error(`worker_ssh may not set ${what}: it could run a command or forward a connection. Remove it from factory.json.`);
}

// The checked worker_ssh: a list of separate arguments, each an allowed flag
// with its value, or -o with an allowed keyword. Anything else is refused.
export function validateWorkerSsh(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || list.some((arg) => typeof arg !== "string")) throw new Error("worker_ssh must be a list of ssh arguments, like [\"-p\", \"2222\"]");
  if (list.some((arg) => /[\0\n\r]/.test(arg))) throw new Error("worker_ssh arguments may not hold line breaks");
  const out = [];
  for (let index = 0; index < list.length; index += 1) {
    const arg = list[index];
    const flag = arg.slice(0, 2);
    if (flag === "-o") {
      const value = arg.length > 2 ? arg.slice(2) : list[++index];
      if (!value?.trim()) throw new Error("worker_ssh: -o needs a value like Port=2222");
      const key = keyword(value);
      if (NAMED[key] || key.includes("forward") || key.includes("command") || key.includes("proxy")) throw refuse(NAMED[key] ?? value.trim().split(/[=\s]/)[0]);
      if (!ALLOWED.includes(key)) throw new Error(`worker_ssh may not set -o ${value.trim().split(/[=\s]/)[0]}; allowed: ${ALLOWED.join(", ")}`);
      out.push("-o", value);
      continue;
    }
    if (FLAG_NAMES[flag]) throw refuse(FLAG_NAMES[flag]);
    if (!(flag in FLAGS) || (!FLAGS[flag] && arg.length > 2)) throw new Error(`worker_ssh may not hold "${arg}"; allowed flags: ${Object.keys(FLAGS).join(" ")} and -o`);
    if (!FLAGS[flag]) {
      out.push(arg);
      continue;
    }
    const value = arg.length > 2 ? arg.slice(2) : list[++index];
    if (!value || value.startsWith("-")) throw new Error(`worker_ssh: ${flag} needs a value`);
    out.push(flag, value);
  }
  return out;
}

// The port the checked worker_ssh names (-p or -o Port), for ssh-keyscan;
// else 22. ssh keeps the first one given.
export function sshPort(extra) {
  for (let index = 0; index < extra.length - 1; index += 1) {
    const next = extra[index + 1];
    const value = extra[index] === "-p" ? next : extra[index] === "-o" && keyword(next) === "port" ? next.trim().split(/[=\s]+/)[1] : undefined;
    if (value === undefined) continue;
    if (!/^\d{1,5}$/.test(value)) throw new Error(`worker_ssh names port "${value}", which is not a port number`);
    return Number(value);
  }
  return 22;
}

// The host name in worker_host, without the user or brackets.
export function hostName(host) {
  return host.slice(host.lastIndexOf("@") + 1).replace(/^\[|\]$/g, "");
}

// How a known_hosts line names this host and port.
export function knownName(host, port) {
  return port === 22 ? hostName(host) : `[${hostName(host)}]:${port}`;
}

// One argument for the remote shell: ssh joins its command into one string
// that the login shell there reads, so each word is single-quoted.
export function quote(arg) {
  return `'${String(arg).replace(/'/g, "'\\''")}'`;
}

export function remoteCommand(args) {
  return args.map(quote).join(" ");
}

// The SHA256 fingerprint ssh-keygen -l prints for a known_hosts line.
export function fingerprint(line) {
  const [, type, key] = line.trim().split(/\s+/);
  if (!type || !key) return "";
  return `SHA256:${createHash("sha256").update(Buffer.from(key, "base64")).digest("base64").replace(/=+$/, "")}`;
}
