// Audit findings: a scheduled run whose result carries `findings` (the
// shipped audits are examples; the factory names none of them) has each
// one filed for triage as an issue from "audit:<name>", which never merges
// without a human. A flow can file one itself instead, with POST
// /api/issues and that source.

import { priorityFromSeverity } from "../core/priority.mjs";

// The audit-filed issue this one came from: itself when an audit filed it
// (any `audit:` source), or the one triage folded in, split it from or it
// references. "" when none. Its patch never merges without a human.
export const auditOrigin = (issue) => (String(issue.source ?? "").startsWith("audit:") ? issue.id : issue.audited || "");

// The audit's name: the result's `source`, else the def, as a source the
// API would accept.
const auditName = (result, def) => {
  const name = String(result.source ?? def ?? "").replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 80);
  return name || "audit";
};

// Files the findings of a scheduled run's result. Returns { findings, filed }.
export async function fileFindings(factory, entry, result, runId) {
  const findings = result.findings.filter((finding) => finding && typeof finding === "object");
  const name = auditName(result, entry.def);
  let filed = 0;
  for (const finding of findings) if (await factory.fileFinding(finding, name, runId)) filed += 1;
  return { findings: findings.length, filed };
}

// An issue id the finding names that is itself untrusted, or that came from
// an untrusted author. "" when the evidence is trusted or unknown.
function evidenceUntrusted(factory, finding) {
  const text = `${finding.untrusted ?? ""}\n${finding.body ?? ""}\n${finding.location ?? ""}`;
  const seen = new Set();
  for (const match of text.matchAll(/\b(I-\d+)\b/g)) {
    const id = match[1];
    if (seen.has(id)) continue;
    seen.add(id);
    const issue = factory.store.getIssue(id);
    if (issue && (issue.untrusted || (issue.external && issue.external.trusted === false))) return id;
  }
  return "";
}

// Files one audit finding for triage unless the same root cause is
// already filed. A finding a human or triage rejected stays rejected; one
// whose fix was delivered is filed again, because it has come back.
// A finding that proposes a workflow change is a workflow edit (it always
// needs a human). Evidence from an untrusted issue marks this one untrusted.
export async function fileFinding(factory, finding, source, runId) {
  const fingerprint = String(finding.fingerprint ?? "");
  // The newest issue filed for the same root cause, if any.
  const known = fingerprint && factory.store.listIssues().find((issue) => issue.fingerprint === fingerprint);
  if (known && known.state !== "done") return false;
  const workflow = finding.proposal === "flows";
  const untrusted = evidenceUntrusted(factory, finding);
  const body = [
    finding.body,
    finding.location ? `**Location:** \`${finding.location}\`` : "",
    `_Filed by the ${source} audit (run ${runId})._`,
    known ? `_Seen before as ${known.id}, which was delivered. It is back._` : "",
  ].filter(Boolean).join("\n\n");
  await factory.store.createIssue({
    title: finding.title,
    body,
    source: `audit:${source}`,
    priority: priorityFromSeverity(finding.severity),
    fingerprint,
    by: "factory",
    ...(untrusted ? { untrusted } : {}),
    ...(workflow ? { type: "flows", state: "ready", plan: body, safety: 1 } : {}),
  });
  return true;
}
