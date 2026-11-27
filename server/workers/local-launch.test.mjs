// A worker on this machine starts through commands.mjs, the launcher that
// does not know about a remote host. With no worker_host its arguments are
// that function's, so a later mount is not a second list to keep in step.
// Nothing in them is ssh, a tunnel or a forward. A factory without
// worker_host never makes a remote worker.

import assert from "node:assert/strict";
import { test } from "node:test";

import { dockerCommand } from "./commands.mjs";
import { RemoteWorker, Worker, Workers } from "./index.mjs";

const config = (isolation) => ({
  isolation,
  workerImage: "jaiph-factory/worker:latest",
  workerMemory: "",
  env: { PATH: "/bin", ANTHROPIC_API_KEY: "sk-test-key", GITHUB_TOKEN: "gh-test-token" },
  children: [],
  home: "/factory",
  contractFile: "/factory/contract.json",
  stateDir: "/state",
  cloneDir: "/state/clone",
  handoffDir: "/state/handoff",
  scratchDir: "/state/scratch",
  runsDir: "/runs",
  contextDir: "/state/context",
  archiveDir: "/state/archive",
  flowsRel: ".jaiph/factory/flows",
  maxConcurrent: 2,
  usageCommand: "usage-cmd",
  cursorCommand: "",
  githubApi: "",
  chaosCommand: "",
  jaiph: ["jaiph"],
  demo: false,
});

// Each call allocates a port and a container name. Those two are the only
// arguments that differ between two builds of the same worker.
function stableDocker(args, container, port) {
  return args.map((arg, index) => {
    if (arg === container) return "<container>";
    if (args[index - 1] === "-p") return arg.replace(`127.0.0.1:${port}:`, "127.0.0.1:<port>:");
    return arg;
  });
}

const flagged = (args, flag) => args.filter((arg, index) => args[index - 1] === flag);

test("the local Docker agent container's arguments are unchanged", async () => {
  const cfg = config("docker");
  const worker = new Worker(cfg, "agent");
  worker.token = "t0ken";
  const launched = await worker.dockerCommand();
  const first = { container: worker.container, port: worker.port };
  // The same function, with no remote worker: commands.mjs never sees
  // worker_host. A second call only takes a new port and container name.
  const plain = await dockerCommand(worker, cfg.cloneDir);
  const second = { container: worker.container, port: worker.port };

  assert.equal(launched.command, "docker");
  assert.equal(plain.command, "docker");
  assert.equal(launched.cwd, cfg.stateDir);
  assert.equal(plain.cwd, cfg.stateDir);
  assert.equal(launched.input, undefined);
  assert.deepEqual(launched.env, plain.env);
  assert.deepEqual(
    stableDocker(launched.args, first.container, first.port),
    stableDocker(plain.args, second.container, second.port),
  );
  // What this change could have put on a local launch, and did not.
  const text = launched.args.join(" ");
  assert.doesNotMatch(text, /\bssh\b|ClearAllForwardings|ProxyCommand|ProxyJump|LocalCommand|known_hosts/);
  assert.equal(launched.args.includes("-L"), false);
  const publish = (args, port) => flagged(args, "-p").map((arg) => arg.replace(`127.0.0.1:${port}:`, "127.0.0.1:<port>:"));
  assert.deepEqual(publish(launched.args, first.port), publish(plain.args, second.port));
  assert.deepEqual(flagged(launched.args, "-v"), flagged(plain.args, "-v"));
  assert.ok(flagged(launched.args, "-v").length > 0);
  assert.match(first.container, /^jaiph-factory-[0-9a-f]{8}$/);
});

test("the local jaiph serve process's arguments are unchanged in both roles", () => {
  for (const role of ["all", "host"]) {
    const worker = new Worker(config(role === "all" ? "host" : "docker"), role);
    worker.token = "t0ken";
    const { command, args, env, cwd } = worker.localCommand();
    assert.equal(command, "jaiph");
    assert.equal(cwd, "/state/clone");
    assert.deepEqual(args, [
      "serve", "--host", "127.0.0.1", "--port", "0", "--workspace", "/state/clone",
      "--env", "FACTORY_SCRATCH=/state/scratch",
      "--env", "FACTORY_JAIPH=jaiph",
      "--env", "FACTORY_CONTRACT=/factory/contract.json",
      "--env", "FACTORY_USAGE_CMD=usage-cmd",
      "--env", "FACTORY_CURSOR_CMD=",
      "--env", "CLAUDE_CODE_OAUTH_TOKEN=",
      "--env", "GITHUB_TOKEN",
      "--env", "FACTORY_GITHUB_API=",
      "--env", "FACTORY_CHAOS_CMD=",
      "--env", "FACTORY_API=/state/api.json",
      "/state/clone/.jaiph/factory/flows/factory.jh",
    ], role);
    assert.equal(env.ANTHROPIC_API_KEY, role === "host" ? undefined : "sk-test-key", role);
  }
});

test("without worker_host no remote worker is made", () => {
  for (const isolation of ["docker", "host"]) {
    const workers = new Workers(config(isolation));
    assert.equal(workers.remote, false);
    assert.equal(workers.keys, null);
    assert.ok(workers.current().every((worker) => !(worker instanceof RemoteWorker)), isolation);
    assert.equal(workers.remoteInfo(), null);
    assert.equal(workers.retryNow(), false);
    assert.equal(workers.split, isolation === "docker");
  }
});
