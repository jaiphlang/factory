// When the shipped workflows differ from the copies this repository recorded
// in shipped.json, open workflow-upgrade issue(s) for this factory version.
// Each customized file is a three-way merge: base = previous shipped, ours =
// the copy, theirs = new shipped. The workflow files are not edited. A merge
// that cannot be built is still filed with both sides, and does not stop
// start. When the body would hit the rewire clip, one issue per file is
// filed, and a file that still would not fit is split into further issues,
// so nothing is truncated. A second call for the same version adds nothing.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  formatFileUpgrade,
  packUpgrade,
  recoverBaseBytes,
  REWIRE_LIMIT,
  sha256,
  threeWayMerge,
  toText,
  unifiedDiffBytes,
  wouldExceedClip,
} from "./workflow-upgrade-merge.mjs";

export const id = "0003-workflow-upgrade";
export const touches = ["ledger"];

const INTRO = "This release changed the shipped workflows. The copies in this repository were not changed. Update the copies from the three-way merge below, and change nothing else.";
const NO_DIFF = "This release changed the shipped workflows. The copies in this repository were not changed. The upgrade could not be built, so compare the shipped workflows with your copies and update them yourself.";

export function workflowUpgradeFingerprint(version, path) {
  const base = `workflow-upgrade:${version ?? ""}`;
  return path ? `${base}:${path}` : base;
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

function couldNot(label, detail, ctx) {
  const reason = visibleReason(detail, ctx);
  return reason ? `could not upgrade ${label}: ${reason}` : `could not upgrade ${label}`;
}

function upgradeBody(sections, failures) {
  if (!sections.length) return `${NO_DIFF}\n\n${failures.join("\n")}`;
  const lead = failures.length ? `${failures.join("\n")}\n\n` : "";
  return `${INTRO}\n\n${lead}${sections.join("\n\n")}`;
}

function resolveBase(key, expected, oursBytes, ctx) {
  if (oursBytes && sha256(oursBytes) === expected) return oursBytes;
  return recoverBaseBytes(key, expected, ctx);
}

function sided(key, label, kind, upstreamDiff, oursBytes, theirsBytes, detail) {
  return {
    key,
    label,
    entry: { label, kind, upstreamDiff, oursText: toText(oursBytes), theirsText: toText(theirsBytes), detail },
  };
}

function fileUpgrade(key, shipped, recorded, flows, ctx) {
  const label = localOf(key, flows);
  if (!label) return null;
  const expected = recorded[key];
  const theirsBytes = readFileSync(shipped.file);
  const local = join(ctx.cloneDir, label);
  const oursBytes = existsSync(local) ? readFileSync(local) : null;
  if (oursBytes && sha256(oursBytes) === shipped.hash) return null;

  const baseBytes = typeof expected === "string" ? resolveBase(key, expected, oursBytes, ctx) : null;
  let upstreamDiff = "";
  if (baseBytes) {
    const upstream = unifiedDiffBytes(baseBytes, theirsBytes, label, diffFromResult);
    if (upstream.error) return { failure: couldNot(label, upstream.error, ctx) };
    upstreamDiff = upstream.diff || "";
  }

  if (!baseBytes) {
    return sided(key, label, "unresolved", upstreamDiff, oursBytes, theirsBytes, "The previous shipped version could not be recovered, so this file is unresolved. Compare both sides and merge yourself.");
  }

  const merge = threeWayMerge(baseBytes, oursBytes ?? Buffer.alloc(0), theirsBytes);
  if (merge.error) {
    const reason = visibleReason(merge.error, ctx);
    const detail = `This file could not be merged automatically${reason ? ` (${reason})` : ""}. Keep your customizations and take what you need from the shipped side. Do not guess.`;
    return sided(key, label, "conflict", upstreamDiff, oursBytes, theirsBytes, detail);
  }
  if (merge.conflict) {
    return sided(key, label, "conflict", upstreamDiff, oursBytes, theirsBytes, "This file could not be merged automatically. Keep your customizations and take what you need from the shipped side. Do not guess.");
  }
  return {
    key,
    label,
    oursBytes,
    entry: { label, kind: "merged", upstreamDiff, merged: merge.merged },
  };
}

// Upgrade sections for shipped files whose recorded hash is stale and whose
// copy is not already the shipped bytes. Null when there is no shipped.json.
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
    try {
      const outcome = fileUpgrade(key, shipped[key], recorded, flows, ctx);
      if (!outcome) continue;
      if (outcome.failure) failures.push(outcome.failure);
      else parts.push(outcome);
    } catch (error) {
      const label = localOf(key, flows) || key;
      failures.push(couldNot(label, error?.message ?? error, ctx));
    }
  }
  return { parts, failures };
}

function alreadyFiled(store, version) {
  const combined = workflowUpgradeFingerprint(version);
  const prefix = `${combined}:`;
  const fingerprints = new Set();
  for (const issue of store.listIssues()) {
    const mark = issue.fingerprint ?? "";
    if (mark === combined) return { combined: true, fingerprints };
    if (mark.startsWith(prefix)) fingerprints.add(mark);
  }
  return { combined: false, fingerprints };
}

async function createUpgradeIssue(store, { title, body, fingerprint, note, after = "" }) {
  return store.createIssue({
    title,
    body,
    plan: body,
    source: "upgrade",
    state: "ready",
    type: "flows",
    safety: 1,
    priority: "high",
    by: "factory",
    fingerprint,
    note,
    after,
  });
}

// The current→merged patch, when the exact file would not fit in one issue.
function withPatch(part, room) {
  const entry = part.entry;
  if (entry.kind !== "merged" || entry.patch) return entry;
  if (formatFileUpgrade(entry).length <= room) return entry;
  const applied = unifiedDiffBytes(part.oursBytes ?? Buffer.alloc(0), Buffer.from(entry.merged), entry.label, diffFromResult);
  if (applied.error || !applied.diff) return entry;
  return { ...entry, patch: applied.diff };
}

function sectionRoom(failures) {
  return REWIRE_LIMIT - upgradeBody([""], failures).length;
}

export async function openWorkflowUpgrade(ctx) {
  const version = ctx.factoryVersion;
  const filed = alreadyFiled(ctx.store, version);
  if (filed.combined) return null;

  let found;
  try {
    found = workflowUpgradeDiff(ctx);
  } catch (error) {
    found = { parts: [], failures: [couldNot("the shipped workflows", error?.message ?? error, ctx)] };
  }
  if (!found || (!found.parts.length && !found.failures.length)) return null;

  const combinedBody = upgradeBody(found.parts.map((part) => formatFileUpgrade(part.entry)), found.failures);
  // One issue when it fits in the rewire instruction. Otherwise one issue per
  // path, and further issues for a file that still would not fit, each within
  // the clip. Nothing is truncated.
  if (found.parts.length > 0 && !wouldExceedClip(combinedBody)) {
    if (filed.fingerprints.size) return null;
    return createUpgradeIssue(ctx.store, {
      title: "Upgrade the workflows",
      body: combinedBody,
      fingerprint: workflowUpgradeFingerprint(version),
      note: "shipped workflows differ",
    });
  }

  if (found.parts.length > 0) {
    const room = Math.max(1, sectionRoom(found.failures));
    const created = [];
    let first = true;
    const known = new Map(ctx.store.listIssues().map((issue) => [issue.fingerprint ?? "", issue.id]));
    for (const part of found.parts) {
      const sections = packUpgrade(withPatch(part, room), room);
      let previous = "";
      for (let index = 0; index < sections.length; index += 1) {
        const fingerprint = workflowUpgradeFingerprint(version, index === 0 ? part.key : `${part.key}:${index + 1}`);
        const existingId = known.get(fingerprint);
        if (existingId || filed.fingerprints.has(fingerprint)) {
          if (existingId) previous = existingId;
          continue;
        }
        const failures = first ? found.failures : [];
        first = false;
        const issue = await createUpgradeIssue(ctx.store, {
          title: sections.length > 1 ? `Upgrade the workflows (${part.label}, part ${index + 1})` : `Upgrade the workflows (${part.label})`,
          body: upgradeBody([sections[index]], failures),
          fingerprint,
          note: `shipped workflows differ: ${part.key}`,
          after: previous,
        });
        previous = issue.id;
        known.set(fingerprint, issue.id);
        created.push(issue);
      }
    }
    if (!created.length && !filed.fingerprints.size && found.failures.length) {
      return createUpgradeIssue(ctx.store, {
        title: "Upgrade the workflows",
        body: upgradeBody([], found.failures),
        fingerprint: workflowUpgradeFingerprint(version),
        note: "shipped workflows differ",
      });
    }
    return created[0] ?? null;
  }

  if (filed.fingerprints.size) return null;
  return createUpgradeIssue(ctx.store, {
    title: "Upgrade the workflows",
    body: combinedBody,
    fingerprint: workflowUpgradeFingerprint(version),
    note: "shipped workflows differ",
  });
}

export function up(ctx) {
  return openWorkflowUpgrade(ctx);
}
