// One chaos run: builds the world from a plan, plays its rounds, drains, and
// checks the invariants between rounds and at the end.

import { existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { checkInvariants, failed, formatResults, TERMINAL_STATES } from "./invariants.mjs";
import { Operator } from "./operator.mjs";
import { FactoryProcess, Origin, git, isAncestor, markers } from "./world.mjs";
import { ACTIVE_STATES, HUMAN_STATES } from "../server/ledger/index.mjs";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const STEP_MS = 500;

// The factories' environment: a stand-in agent and nothing that could reach
// a real one, a tracker or a launcher.
function factoryEnv(home) {
  const env = {
    ...process.env,
    FACTORY_PORT: "0",
    FACTORY_HOST: "127.0.0.1",
    FACTORY_TICK_MS: "200",
    FACTORY_TOKEN: "",
    FACTORY_ISOLATION: "host",
    FACTORY_SUPERVISED: "1",
    FACTORY_WORKER_IMAGE: "",
    FACTORY_DEMO: "",
    FACTORY_USAGE_CMD: `python3 ${join(home, "demo", "fake-usage")}`,
    FACTORY_CURSOR_CMD: "true",
    GITHUB_TOKEN: "",
    ANTHROPIC_API_KEY: "",
    CLAUDE_CODE_OAUTH_TOKEN: "",
    CURSOR_API_KEY: "",
    OPENAI_API_KEY: "",
  };
  for (const key of ["FACTORY_CONFIG", "FACTORY_WORKSPACE", "FACTORY_STATE", "FACTORY_RUNS", "FACTORY_PROJECT", "FACTORY_GITHUB_API", "JAIPH_AGENT_MODEL"]) delete env[key];
  return env;
}

export class Scenario {
  constructor(plan, { root, home, say, log }) {
    this.plan = plan;
    this.root = root;
    this.home = home;
    this.say = say;
    this.log = log;
    this.filed = [];
    this.independent = [];
    this.samples = [];
  }

  async setup() {
    const { settings, seed } = this.plan;
    writeFileSync(join(this.root, "run.json"), JSON.stringify({
      seed, agent: settings.agent, slowMs: settings.slowMs, timeoutMs: settings.timeoutMs, home: this.home, dir: this.root,
    }));
    this.origin = new Origin(this.root, { max_parallel_builds: settings.maxParallelBuilds, max_runs_per_day: settings.maxRunsPerDay });
    const env = factoryEnv(this.home);
    this.factories = this.plan.factories.map((name) => new FactoryProcess({ name, root: this.root, origin: this.origin, home: this.home, env }));
    this.operator = new Operator({ retries: settings.retries, origin: this.origin, log: this.log });
    await Promise.all(this.factories.map((factory) => factory.start()));
  }

  byName(name) {
    return this.factories.find((factory) => factory.name === name);
  }

  // One pass of the stand-in human over every live factory, with a limits sample.
  async operate() {
    for (const factory of this.factories) {
      try {
        const read = await this.operator.step(factory);
        if (read) this.sample(factory, read.status);
      } catch (error) {
        this.log(`${factory.name}: operator: ${error.message.split("\n")[0]}`);
        this.clearStaleLock(factory);
      }
    }
  }

  // A kill during `git pull` into the checkout leaves its lock behind; a
  // human removes a lock nobody holds.
  clearStaleLock(factory) {
    const lock = join(factory.workspace, ".git", "index.lock");
    if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > 5000) {
      rmSync(lock, { force: true });
      this.log(`${factory.name}: removed a stale index.lock from the checkout`);
    }
  }

  sample(factory, status) {
    this.samples.push({
      factory: factory.name,
      building: status.counts.building ?? 0,
      agents: status.in_flight.filter((entry) => entry.role === "agent").length,
      maxAgents: status.agents?.max ?? Infinity,
      lane: status.in_flight.filter((entry) => entry.lane).length,
      maxParallel: status.policy.max_parallel_builds,
      used: status.budget.used,
      limit: status.budget.limit,
    });
  }

  async file(issue) {
    const factory = this.byName(issue.factory);
    const created = await factory.api("/api/issues", { title: `chaos ${issue.key} @${issue.file}`, body: `Append the line "chaos-patch ${issue.key}" to ${issue.file}.` });
    this.filed.push({ ...issue, id: created.id });
    this.log(`${factory.name}: filed ${created.id} (${issue.key} → ${issue.file})`);
  }

  // Waits for the kill's trigger (a stage in flight) or its fallback time,
  // kills the factory's process group, and starts it again after downMs.
  async kill(kill, startedAt) {
    const factory = this.byName(kill.factory);
    let why = "";
    while (!why) {
      if (Date.now() - startedAt >= kill.fallbackMs) why = `at ${((Date.now() - startedAt) / 1000).toFixed(1)}s (${kill.trigger} not seen)`;
      else {
        const status = await factory.api("/api/status").catch(() => null);
        if (kill.trigger === "any" || status?.counts?.[kill.trigger] > 0) why = `while ${kill.trigger}`;
        else await sleep(50);
      }
    }
    factory.kill();
    this.log(`${factory.name}: killed ${why}`);
    await sleep(kill.downMs);
    await factory.start();
    this.log(`${factory.name}: started again`);
    return `killed ${factory.name} ${why}, back after ${(kill.downMs / 1000).toFixed(1)}s`;
  }

  async round({ round, issues, commits, kills }) {
    const startedAt = Date.now();
    const notes = [];
    for (const issue of issues) await this.file(issue);
    notes.push(`filed ${issues.map((issue) => issue.key).join(", ")}`);
    const killing = kills.map((kill) => this.kill(kill, startedAt));
    const pending = [...commits];
    while (Date.now() - startedAt < this.plan.settings.roundSeconds * 1000) {
      for (const commit of pending.filter((entry) => Date.now() - startedAt >= entry.atMs)) {
        pending.splice(pending.indexOf(commit), 1);
        const sha = this.origin.commit(commit.key, commit.file);
        this.independent.push({ key: commit.key, sha });
        this.log(`origin: ${commit.key} → ${commit.file} as ${sha.slice(0, 8)}`);
        notes.push(`origin commit ${commit.key}`);
      }
      await this.operate();
      await sleep(STEP_MS);
    }
    notes.push(...(await Promise.all(killing)));
    const results = await this.check(false);
    this.say(`round ${round}/${this.plan.rounds.length}: ${notes.join("; ")} · ${failed(results).length ? "invariants FAILED" : "invariants ok"}`);
    for (const line of formatResults(failed(results))) this.say(line);
    return results;
  }

  // Lets the factories finish what they started, with the human still at the
  // gates and still pushing, until nothing moves or the time is up.
  async drain() {
    const startedAt = Date.now();
    let quiet = 0;
    while (Date.now() - startedAt < this.plan.settings.drainSeconds * 1000) {
      await this.operate();
      quiet = (await this.idle()) ? quiet + 1 : 0;
      if (quiet >= 3) return (Date.now() - startedAt) / 1000;
      await sleep(STEP_MS * 2);
    }
    return null;
  }

  // Nothing in flight, nothing the factory owns left to do, and every
  // commit it made in the origin unless a human has to resolve a sync.
  async idle() {
    for (const factory of this.factories) {
      const read = await factory.read().catch(() => null);
      if (!read) return false;
      const { status, issues } = read;
      if (status.in_flight.length || status.clone.pull?.pending) return false;
      if (issues.some((issue) => !TERMINAL_STATES.includes(issue.state) && !HUMAN_STATES.includes(issue.state))) return false;
      if (!status.clone.sync_error && !isAncestor(this.origin.dir, status.clone.head, "main")) return false;
    }
    return true;
  }

  async snapshot(final) {
    const factories = [];
    for (const factory of this.factories) {
      const reads = [];
      for (let index = 0; index < 2 && factory.alive; index += 1) {
        if (index) await sleep(1500);
        const read = await factory.read().catch(() => null);
        if (read) reads.push({ issues: read.issues, inFlight: read.status.in_flight });
      }
      factories.push({ name: factory.name, reads });
    }
    const markerLines = { origin: markers(this.origin.dir, "main") };
    const integrated = {};
    for (const factory of this.factories) {
      markerLines[factory.name] = markers(factory.cloneDir, "HEAD");
      integrated[factory.name] = isAncestor(this.origin.dir, git(factory.cloneDir, "rev-parse", "HEAD"), "main");
    }
    const heads = this.origin.heads;
    return {
      final,
      filed: this.filed,
      factories,
      markers: markerLines,
      integrated,
      independent: this.independent.map((commit) => ({ ...commit, reachable: isAncestor(this.origin.dir, commit.sha, "main") })),
      originSteps: heads.slice(1).map((to, index) => ({ from: heads[index], to, forward: isAncestor(this.origin.dir, heads[index], to) })),
      samples: this.samples,
    };
  }

  async check(final) {
    this.origin.observe();
    const snapshot = await this.snapshot(final);
    this.last = snapshot;
    return checkInvariants(snapshot);
  }

  // Per factory, how many issues ended in each state.
  outcome() {
    return (this.last?.factories ?? []).map(({ name, reads }) => {
      const counts = {};
      for (const issue of reads.at(-1)?.issues ?? []) counts[issue.state] = (counts[issue.state] ?? 0) + 1;
      const active = Object.keys(counts).filter((state) => ACTIVE_STATES.includes(state));
      return `${name}: ${Object.entries(counts).map(([state, count]) => `${count} ${state}`).join(", ") || "no issues"}${active.length ? " (still running)" : ""}`;
    });
  }

  async stop() {
    await Promise.all((this.factories ?? []).map((factory) => factory.stop()));
  }
}
