// Scheduled audits: read-only runs whose findings become issues for triage.

import { priorityFromSeverity } from "../core/priority.mjs";
import { clip } from "../core/text.mjs";

export const AUDIT_DEFS = ["security_audit", "docs_parity", "dependency_audit", "code_health", "chaos_check"];

// The audit-filed issue this one came from: itself when an audit filed it
// (any `audit:` source), or the one triage folded in, split it from or it
// references. "" when none. Its patch never merges without a human.
export const auditOrigin = (issue) => (String(issue.source ?? "").startsWith("audit:") ? issue.id : issue.audited || "");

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
      if (factory.fileFinding(finding, result.source ?? entry.def, run.run_id)) last.filed += 1;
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

// Files one audit finding for triage unless the same root cause is
// already filed. A finding a human or triage rejected stays rejected; one
// whose fix was delivered is filed again, because it has come back.
export function fileFinding(factory, finding, source, runId) {
  const fingerprint = String(finding.fingerprint ?? "");
  // The newest issue filed for the same root cause, if any.
  const known = fingerprint && factory.store.listIssues().find((issue) => issue.fingerprint === fingerprint);
  if (known && known.state !== "done") return false;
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
    priority: priorityFromSeverity(finding.severity),
    fingerprint,
    by: "factory",
  });
  return true;
}
