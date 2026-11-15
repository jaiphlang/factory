// Scheduled audits: read-only runs whose findings become proposals.

import { ActionError } from "../core/errors.mjs";
import { clip } from "../core/text.mjs";

export const AUDIT_DEFS = ["security_audit", "docs_parity", "dependency_audit", "code_health"];
const AUTO_SEVERITIES = ["critical", "high"];

export function settleAudit(factory, entry, run) {
  const scheduleId = entry.schedule;
  const saved = scheduleId ? (factory.store.state.schedules[scheduleId] ??= {}) : null;
  const last = { at: new Date().toISOString(), run_id: run.run_id, status: run.status, summary: "", filed: 0, findings: 0 };
  try {
    if (run.status !== "succeeded") throw new Error(clip(run.result_text, 1500));
    const result = factory.parseResult(run);
    const findings = Array.isArray(result.findings) ? result.findings : [];
    last.summary = String(result.summary ?? "");
    last.findings = findings.length;
    for (const finding of findings) {
      if (factory.fileProposal(finding, result.source ?? entry.def, run.run_id)) last.filed += 1;
    }
  } catch (error) {
    last.status = "failed";
    last.summary = error.message;
  }
  if (saved) {
    saved.last = last;
    factory.store.saveState();
  }
  factory.log(`${entry.def} ${last.status}: ${last.findings} finding(s), ${last.filed} new`);
}

// Files one audit finding in the inbox unless the same root cause is
// already there. A finding a human dismissed stays dismissed; one whose
// fix was delivered is filed again, because it has come back.
export function fileProposal(factory, finding, source, runId) {
  const fingerprint = String(finding.fingerprint ?? "");
  // The newest issue filed for the same root cause, if any.
  const known = fingerprint && factory.store.listIssues().find((issue) => issue.fingerprint === fingerprint);
  if (known && known.state !== "done") return false;
  const auto = factory.policy.proposals === "auto" && AUTO_SEVERITIES.includes(finding.severity);
  const body = [
    finding.body,
    finding.location ? `**Location:** \`${finding.location}\`` : "",
    `_Filed by the ${source} audit (run ${runId})._`,
    known ? `_Seen before as ${known.id}, which was delivered. It is back._` : "",
  ].filter(Boolean).join("\n\n");
  factory.store.createIssue({
    title: finding.title,
    body,
    source: `audit:${source}`,
    state: auto ? "queued" : "proposed",
    severity: finding.severity,
    fingerprint,
    by: "factory",
  });
  return true;
}

export async function runSchedule(factory, schedule, by) {
  if (factory.store.state.active.some((entry) => entry.schedule === schedule.id)) {
    throw new ActionError(`${schedule.id} is already running`);
  }
  return factory.dispatch(schedule.def, schedule.args, { schedule: schedule.id, by });
}
