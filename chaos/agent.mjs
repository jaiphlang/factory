// The chaos run's stand-in agent. Jaiph's cursor backend pipes each prompt
// to this program (through a small wrapper the harness writes per factory)
// and reads the answer from stdout.
//
//   node chaos/agent.mjs <run.json> <factory>
//
// It first asks the fault plan what happens to this call: fail, time out, or
// answer slowly. Then a build appends one marker line, "chaos-patch <key>",
// to the file named in the issue title ("chaos f1-r2-1 @SHARED.md"), so the
// invariants can count where each patch ended up. Every other prompt goes to
// the demo agent (demo/fake-agent), which also resolves conflicts by keeping
// both sides.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { agentFault } from "./plan.mjs";

// The same order as demo/fake-agent, which answers what this one passes on.
export function promptKind(prompt) {
  if (prompt.includes('- status: "planned"')) return "triage";
  if (prompt.includes('- status: "approve"')) return "review";
  if (prompt.includes("Replaying it on the current commit") || prompt.includes("<merge_conflict")) return "conflict";
  if (prompt.includes("<flow_edit")) return "flow_edit";
  if (prompt.includes("check command failed")) return "repair";
  if (prompt.includes("<approved_plan>")) return "build";
  return "other";
}

// The issue key and target file from a title like "chaos f1-r2-1 @SHARED.md".
// Read from the title, as demo/fake-agent does: a triage prompt also lists
// the other issues' titles.
export function chaosTitle(prompt) {
  const title = /<title>([\s\S]*?)<\/title>/.exec(prompt)?.[1] ?? /Title:\s*(.+)/.exec(prompt)?.[1] ?? "";
  const match = /chaos ([a-z0-9]+-r\d+-\d+) @([A-Za-z0-9_.-]+)/.exec(title);
  return match ? { key: match[1], file: match[2] } : null;
}

export const patchMarker = (key) => `chaos-patch ${key}`;

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function main() {
  const [runFile, factory] = process.argv.slice(2);
  const run = JSON.parse(readFileSync(runFile, "utf8"));
  const prompt = readFileSync(0, "utf8");
  const kind = promptKind(prompt);
  const target = chaosTitle(prompt);
  const key = target?.key ?? "other";

  // Calls for the same factory, kind and key are numbered, so a retry rolls again.
  const calls = join(run.dir, "agent-calls");
  mkdirSync(calls, { recursive: true });
  const counter = join(calls, `${factory}.${kind}.${key}`);
  appendFileSync(counter, ".");
  const attempt = statSync(counter).size;
  const fault = agentFault(run.seed, run.agent, { factory, kind, key, attempt });
  appendFileSync(join(run.dir, "agent.log"), `${new Date().toISOString()} ${factory} ${kind} ${key} #${attempt}${fault ? ` ${fault}` : ""}\n`);

  if (fault === "fail") {
    process.stderr.write("chaos: injected agent failure\n");
    process.exit(1);
  }
  if (fault === "timeout") {
    sleep(run.timeoutMs);
    process.stderr.write("chaos: injected agent timeout\n");
    process.exit(124);
  }
  if (fault === "slow") sleep(run.slowMs);

  if (kind === "build" && target) {
    const dir = /Task directory:\s*(\S+)/.exec(prompt)?.[1];
    if (!dir) {
      process.stderr.write("chaos: the build prompt has no task directory\n");
      process.exit(1);
    }
    // Idempotent: a rebuild on top of a prior patch must not add a second line.
    const file = join(dir, target.file);
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (!text.split("\n").includes(patchMarker(key))) appendFileSync(file, `${patchMarker(key)}\n`);
    // Scored like the demo agent's builds, so patches merge as before scores.
    process.stdout.write(`Implemented the plan.\n${JSON.stringify({ status: "built", reason: "", question: "", confidence_score: 9, confidence_reason: "none", confidence_note: "Chaos: one marker line.", assumptions: [], key_changes: [] })}\n`);
    return;
  }
  const demo = spawnSync("python3", [join(run.home, "demo", "fake-agent")], { input: prompt, encoding: "utf8" });
  process.stdout.write(demo.stdout ?? "");
  process.stderr.write(demo.stderr ?? "");
  process.exit(demo.status ?? 1);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main();
