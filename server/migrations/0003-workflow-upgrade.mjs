// When the shipped workflows differ from the copies this repository recorded
// in shipped.json, open one workflow-upgrade issue for this factory version.
// The workflow files are not edited. A diff that cannot be built is still
// filed, without the diff, and does not stop start. A second call for the
// same version adds nothing. A later release that changes the shipped
// workflows adds a numbered migration that calls openWorkflowUpgrade again.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { clip } from "../core/text.mjs";

export const id = "0003-workflow-upgrade";
export const touches = ["ledger"];

const INTRO = "This release changed the shipped workflows. The copies in this repository were not changed. Update the copies to match the diff, and change nothing else.";
const NO_DIFF = "This release changed the shipped workflows. The copies in this repository were not changed. The diff could not be built, so compare the shipped workflows with your copies and update them yourself.";
const DIFF_LIMIT = 16000;
// The 1MB default kills a large diff and used to refuse every later start.
// Anything still too large is filed without a diff.
const DIFF_MAX_BUFFER = 32 * 1024 * 1024;

export function workflowUpgradeFingerprint(version) {
  return `workflow-upgrade:${version ?? ""}`;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function firstLine(text) {
  return String(text ?? "").split("\n").map((line) => line.trim()).find(Boolean) ?? "";
}

function visibleReason(text, ctx) {
  let reason = firstLine(text);
  for (const dir of [ctx?.cloneDir, ctx?.home]) {
    if (dir) reason = reason.split(dir).join(".");
  }
  return reason.trim();
}

function walk(dir, prefix, out) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const key = `${prefix}/${name}`;
    if (statSync(path).isDirectory()) walk(path, key, out);
    else out[key] = { hash: sha256(readFileSync(path)), file: path };
  }
}

function shippedFiles(home) {
  const out = {};
  walk(join(home, "flows"), "flows", out);
  walk(join(home, "skills"), "skills", out);
  walk(join(home, "scorers"), "scorers", out);
  return out;
}

function recordedHashes(cloneDir) {
  const file = join(cloneDir, ".jaiph", "factory", "shipped.json");
  if (!existsSync(file)) return null;
  try {
    const files = JSON.parse(readFileSync(file, "utf8"))?.files;
    if (!files || typeof files !== "object" || Array.isArray(files)) return null;
    return files;
  } catch {
    return null;
  }
}

function flowsDirectory(factoryJson) {
  const fallback = ".jaiph/factory/flows";
  if (!factoryJson || !existsSync(factoryJson)) return fallback;
  try {
    const value = JSON.parse(readFileSync(factoryJson, "utf8")).flows;
    if (value === undefined || value === "") return fallback;
    const rel = String(value).replace(/\/+$/, "");
    const parts = rel.split("/");
    if (!rel || rel.startsWith("/") || parts.some((part) => !part || part === "." || part === "..")) return fallback;
    return rel;
  } catch {
    return fallback;
  }
}

function localOf(key, flows) {
  if (key.startsWith("flows/")) return `${flows}/${key.slice("flows/".length)}`;
  if (key.startsWith("skills/") || key.startsWith("scorers/")) return `.jaiph/factory/${key}`;
  return "";
}

// Headers are only the lines before the first hunk. A later line whose text
// starts with "+++ " or "--- " is content and stays as it is.
export function relabelDiff(stdout, label) {
  const lines = String(stdout).split("\n");
  let headers = true;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!headers) continue;
    if (line.startsWith("@@")) {
      headers = false;
      continue;
    }
    if (line.startsWith("diff --git ")) lines[i] = `diff --git a/${label} b/${label}`;
    else if (line.startsWith("Binary files ")) lines[i] = `Binary files ${label} differ`;
    else if (line.startsWith("+++ ")) lines[i] = `+++ b/${label}`;
    else if (line.startsWith("--- /dev/null")) lines[i] = "--- /dev/null";
    else if (line.startsWith("--- ")) lines[i] = `--- a/${label}`;
  }
  return lines.join("\n").replace(/\n$/, "");
}

// A failed diff is `{ error }` and keeps none of the output, including a
// buffer that was cut off. `{ diff }` is the relabelled text, or "".
export function diffFromResult(result, label) {
  const failed = result.error || result.signal || (result.status !== 0 && result.status !== 1);
  if (failed) {
    const fromError = typeof result.error === "string" ? result.error : result.error?.message;
    const detail = firstLine(fromError) || (result.signal ? `killed by ${result.signal}` : "") || firstLine(result.stderr) || `git diff exited ${result.status}`;
    return { error: detail };
  }
  if (!result.stdout) return { diff: "" };
  return { diff: relabelDiff(result.stdout, label) };
}

function unifiedDiff(before, after, label) {
  const result = spawnSync("git", ["diff", "--no-index", "--no-color", "--no-ext-diff", "--", before, after], {
    encoding: "utf8",
    maxBuffer: DIFF_MAX_BUFFER,
  });
  return diffFromResult(result, label);
}

function couldNotDiff(label, detail, ctx) {
  const reason = visibleReason(detail, ctx);
  return reason ? `could not diff ${label}: ${reason}` : `could not diff ${label}`;
}

function upgradeBody(parts, failures) {
  if (!parts.length) return `${NO_DIFF}\n\n${failures.join("\n")}`;
  const lead = failures.length ? `${failures.join("\n")}\n\n` : "";
  return `${INTRO}\n\n${clip(`${lead}${parts.join("\n")}`, DIFF_LIMIT)}`;
}

// The diff of shipped files whose recorded hash is stale and whose copy is
// not already the shipped bytes. Null when there is no shipped.json to
// compare. The copies are only read. A file that cannot be diffed is listed
// in `failures` and is not included as a partial diff.
export function workflowUpgradeDiff(ctx) {
  if (!ctx.cloneDir || !ctx.home) return null;
  const recorded = recordedHashes(ctx.cloneDir);
  if (!recorded) return null;
  const shipped = shippedFiles(ctx.home);
  const flows = flowsDirectory(ctx.factoryJson);
  const parts = [];
  const failures = [];
  for (const key of Object.keys(shipped).sort()) {
    if (recorded[key] === shipped[key].hash) continue;
    const label = localOf(key, flows);
    if (!label) continue;
    try {
      const local = join(ctx.cloneDir, label);
      const localBytes = existsSync(local) ? readFileSync(local) : null;
      if (localBytes && sha256(localBytes) === shipped[key].hash) continue;
      const outcome = unifiedDiff(localBytes ? local : "/dev/null", shipped[key].file, label);
      if (outcome.error) failures.push(couldNotDiff(label, outcome.error, ctx));
      else if (outcome.diff) parts.push(outcome.diff);
    } catch (error) {
      failures.push(couldNotDiff(label, error?.message ?? error, ctx));
    }
  }
  return { parts, failures };
}

export async function openWorkflowUpgrade(ctx) {
  const fingerprint = workflowUpgradeFingerprint(ctx.factoryVersion);
  if (ctx.store.listIssues().some((issue) => issue.fingerprint === fingerprint)) return null;
  let found;
  try {
    found = workflowUpgradeDiff(ctx);
  } catch (error) {
    found = { parts: [], failures: [couldNotDiff("the shipped workflows", error?.message ?? error, ctx)] };
  }
  if (!found || (!found.parts.length && !found.failures.length)) return null;
  const body = upgradeBody(found.parts, found.failures);
  return ctx.store.createIssue({
    title: "Upgrade the workflows",
    body,
    plan: body,
    source: "upgrade",
    state: "ready",
    type: "flows",
    safety: 1,
    priority: "high",
    by: "factory",
    fingerprint,
    note: "shipped workflows differ",
  });
}

export function up(ctx) {
  return openWorkflowUpgrade(ctx);
}
