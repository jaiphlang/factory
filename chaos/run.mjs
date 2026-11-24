#!/usr/bin/env node
// The chaos run: several factories on one repository, a stand-in agent that
// fails and stalls, independent commits, and kills mid-run. See docs/chaos.md.
//
//   npm run chaos -- [--seed <n>] [--factories <n>] [--rounds <n>]
//                    [--round-seconds <n>] [--drain-seconds <n>]
//                    [--plan] [--keep] [--force]
//
// Exit status: 0 when every invariant held (or the run was skipped inside a
// container), 1 when one failed, 2 when the run could not be set up.

import { spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { exitCode, failed, formatResults } from "./invariants.mjs";
import { DEFAULTS, describePlan, makePlan, parseSeed } from "./plan.mjs";
import { Scenario } from "./scenario.mjs";

const home = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NUMBERS = { "--factories": "factories", "--rounds": "rounds", "--round-seconds": "roundSeconds", "--drain-seconds": "drainSeconds" };
const USAGE = `Usage: npm run chaos -- [--seed <n>] [--factories <n>] [--rounds <n>]
                     [--round-seconds <n>] [--drain-seconds <n>] [--plan] [--keep] [--force]

--seed      replay a run: the same seed and options make the same faults
--plan      print the fault plan for the seed and stop
--keep      keep the scratch directory even when every invariant held
--force     run inside a container anyway (see docs/chaos.md)`;

export function parseArgs(argv) {
  const options = { plan: false, keep: false, force: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--seed") options.seed = parseSeed(argv[++index]);
    else if (arg in NUMBERS) {
      const value = Number(argv[++index]);
      if (!Number.isInteger(value) || value < 1) throw new Error(`${arg} needs a whole number of at least 1`);
      options[NUMBERS[arg]] = value;
    } else if (arg === "--plan") options.plan = true;
    else if (arg === "--keep") options.keep = true;
    else if (arg === "--force") options.force = true;
    else if (arg === "-h" || arg === "--help") options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

// Why this process looks like it runs in a container, or "". `probe` is for tests.
export function containerReason(probe = { exists: existsSync, read: (path) => readFileSync(path, "utf8") }) {
  if (probe.exists("/.dockerenv")) return "/.dockerenv exists";
  if (probe.exists("/run/.containerenv")) return "/run/.containerenv exists";
  try {
    if (/docker|containerd|kubepods|libpod|lxc/.test(probe.read("/proc/1/cgroup"))) return "/proc/1/cgroup names a container runtime";
  } catch {
    // Not Linux, or not readable: nothing to go on.
  }
  return "";
}

// The command that replays a run, with every option that changes the plan.
export function replayCommand(seed, options) {
  const flags = Object.entries(NUMBERS)
    .filter(([, key]) => options[key] !== undefined && options[key] !== DEFAULTS[key])
    .map(([flag, key]) => `${flag} ${options[key]}`);
  return `npm run chaos -- --seed ${seed}${flags.length ? ` ${flags.join(" ")}` : ""}`;
}

function missingTools() {
  const tools = [["git", ["--version"]], ["python3", ["--version"]], [(process.env.FACTORY_JAIPH ?? "jaiph").split(/\s+/)[0], ["--version"]]];
  return tools.filter(([command, args]) => spawnSync(command, args, { stdio: "ignore" }).status !== 0).map(([command]) => command);
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`chaos: ${error.message}\n${USAGE}`);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  const seed = options.seed ?? randomInt(1, 2 ** 31);
  const { seed: _seed, plan: _plan, keep: _keep, force: _force, help: _help, ...settings } = options;
  const plan = makePlan(seed, settings);
  console.log(`chaos: seed ${seed}, ${plan.factories.length} factories, ${plan.rounds.length} rounds`);
  console.log(`chaos: replay with: ${replayCommand(seed, settings)}`);
  if (options.plan) {
    for (const line of describePlan(plan)) console.log(line);
    return 0;
  }
  const container = containerReason();
  if (container && !options.force) {
    console.log(`chaos: skipped: this looks like a container (${container}). The run starts several factories, their jaiph workers and git processes, and needs loopback ports; run it on a host, or pass --force. See docs/chaos.md.`);
    return 0;
  }
  const missing = missingTools();
  if (missing.length) {
    console.error(`chaos: cannot run: ${missing.join(", ")} not found`);
    return 2;
  }

  const root = mkdtempSync(join(tmpdir(), "factory-chaos-"));
  const logFile = join(root, "chaos.log");
  const log = (line) => appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
  const say = (line) => {
    console.log(line);
    log(line);
  };
  for (const line of describePlan(plan)) log(`plan: ${line}`);
  const scenario = new Scenario(plan, { root, home, say, log });
  const stop = () => scenario.stop().finally(() => process.exit(130));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  let results;
  try {
    await scenario.setup();
    say(`chaos: ${plan.factories.length} factories up; scratch directory ${root}`);
    for (const round of plan.rounds) await scenario.round(round);
    const drained = await scenario.drain();
    say(drained === null ? `drain: still moving after ${plan.settings.drainSeconds}s; checking anyway` : `drain: settled after ${drained.toFixed(0)}s`);
    results = await scenario.check(true);
  } catch (error) {
    say(`chaos: the run could not finish: ${error.stack ?? error.message}`);
    await scenario.stop();
    say(`chaos: seed ${seed}; logs in ${root}`);
    return 2;
  }
  await scenario.stop();

  for (const line of scenario.outcome()) say(line);
  say("invariants:");
  for (const line of formatResults(results)) say(line);
  const code = exitCode(results);
  if (code === 0) {
    say(`chaos: PASSED, seed ${seed}`);
    if (options.keep) say(`chaos: logs in ${root}`);
    else rmSync(root, { recursive: true, force: true });
  } else {
    say(`chaos: FAILED ${failed(results).length} of ${results.length} invariants, seed ${seed}`);
    say(`chaos: replay with: ${replayCommand(seed, settings)}`);
    say(`chaos: logs in ${root} (chaos.log, agent.log, f*/factory.log)`);
  }
  return code;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exit(await main());
}
