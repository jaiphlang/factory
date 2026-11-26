// Import schedules: issues in from a tracker, and the outcome written back.
// An import schedule is a schedule whose def is in IMPORTS. The def runs on
// the host worker, which holds the tracker's token, and returns
// { source, project, items: [{ id, url, title, body, labels, author }] }.

import { HttpError } from "../core/errors.mjs";
import { PROJECT_REFUSAL, githubProject } from "../core/github.mjs";
import { clip } from "../core/text.mjs";

// Each import def, the tracker it reads, and the def that comments back on
// one of its issues. Both are host defs (HOST_DEFS in server/workers).
export const IMPORTS = {
  import_github_issues: { type: "github", comment: "comment_github_issue" },
};

const REPORT_STATES = ["done", "rejected", "reverted"];

export const isImportDef = (def) => Object.hasOwn(IMPORTS, def);

// Refuses an import schedule's arguments that would send the tracker's
// token anywhere but the project's own API paths. Checked when a schedule
// is saved; one saved before is not rewritten, and its flow refuses it at
// run time with the same sentence.
export function checkImportArgs(def, args) {
  if (IMPORTS[def]?.type === "github" && !githubProject(args?.project)) throw new HttpError(400, PROJECT_REFUSAL);
}

// The logins in a schedule's trusted_authors: separated by commas or spaces.
const trustedAuthors = (args) => String(args?.trusted_authors ?? "").split(/[\s,]+/).filter(Boolean);

// Files each issue the factory has not seen, for triage. An issue is text
// written by someone else: unless its author is in the schedule's
// trusted_authors it is marked untrusted, and its patch never merges without
// a human. Trust is decided here from factory.json, never from the run.
export function settleImport(factory, entry, run, status, text) {
  const schedule = factory.config.schedules.find((item) => item.id === entry.schedule);
  const saved = (factory.store.state.schedules[entry.schedule] ??= {});
  const last = { at: new Date().toISOString(), run_id: entry.run_id, status, summary: "" };
  try {
    if (status !== "succeeded") throw new Error(clip(text, 1500) || `import ${status}`);
    if (!schedule || schedule.def !== entry.def) throw new Error("the schedule was removed or changed while it ran");
    const { type } = IMPORTS[entry.def];
    const result = factory.parseResult(run);
    const project = String(result.project ?? "");
    const items = Array.isArray(result.items) ? result.items : [];
    const trusted = trustedAuthors(schedule.args);
    let filed = 0;
    for (const item of items) {
      const id = String(item.id);
      const seen = factory.store.findIssue((issue) => issue.external?.type === type && issue.external.project === project && issue.external.id === id);
      if (seen) continue;
      const author = String(item.author ?? "");
      factory.store.createIssue({
        title: item.title || `${type} issue ${id}`,
        body: `${item.body || "(The issue has no description.)"}\n\n_Imported from ${item.url || `${type}:${project}#${id}`}, opened by ${author || "unknown"}._`,
        source: type,
        by: "factory",
        external: { schedule: schedule.id, type, project, id, url: String(item.url ?? ""), author, trusted: trusted.includes(author), reported: "" },
      });
      filed += 1;
    }
    last.summary = `${items.length} issue(s), ${filed} new`;
  } catch (error) {
    last.status = "failed";
    last.summary = error.message;
  }
  saved.last = last;
  factory.store.saveState();
  factory.log(`schedule ${entry.schedule} import ${last.status}: ${last.summary.split("\n")[0]}`);
}

const REPORT_LIMIT = 1500;

// Untrusted authors get only the fixed sentence: agent text can echo what the
// author steered it to read, and this goes to a public tracker. A missing
// trusted flag counts as untrusted.
export function reportMessage(factory, issue) {
  const open = issue.external?.trusted === true;
  const extra = (text) => (open && text ? `\n\n${text}` : "");
  let message;
  if (issue.state === "done" && !issue.commit && issue.delegated) {
    message = `Jaiph Factory delegated this issue to the child factory "${issue.delegated.child}", where it was done as ${issue.delegated.issue}, and a maintainer approved the result.`;
  } else if (issue.state === "done") {
    message = `Jaiph Factory landed a change for this issue as commit \`${issue.commit.slice(0, 12)}\` on \`${factory.baseBranch}\` (${issue.merge?.auto ? "merged automatically: risk within the threshold, the reviewing agent recommended it, and the guardrails passed" : "approved by a maintainer"}). It is in the factory's clone and reaches the repository when a maintainer pulls it.${extra(issue.review?.summary)}`;
  } else if (issue.state === "reverted") {
    message = "The change Jaiph Factory landed for this issue was reverted.";
  } else {
    const why = [...issue.thread].reverse().find((entry) => ["declined", "rejected", "dismissed"].includes(entry.kind))?.text;
    message = `Jaiph Factory is not working on this issue.${extra(why)}`;
  }
  return message.length > REPORT_LIMIT ? `${message.slice(0, REPORT_LIMIT - 1)}…` : message;
}

// Tells the tracker how an issue ended, when the schedule that imported it
// has write_back "yes". Each end state is reported once. Issues imported by
// the connectors of older factories are not reported.
export async function reportOutcomes(factory, issues) {
  for (const issue of issues) {
    const external = issue.external;
    if (!external || !REPORT_STATES.includes(issue.state) || external.reported === issue.state) continue;
    const schedule = external.schedule ? factory.config.schedules.find((item) => item.id === external.schedule) : null;
    const comment = schedule && isImportDef(schedule.def) ? IMPORTS[schedule.def].comment : "";
    const report = comment && schedule.args.write_back === "yes";
    // Without the def the write-back is skipped with one plain note, and
    // tried again once the workflows have it.
    if (report && !factory.needsDef(comment)) continue;
    external.reported = issue.state;
    factory.store.saveIssue(issue);
    if (!report) continue;
    await factory.dispatch(comment, { project: external.project, number: external.id, message: factory.reportMessage(issue) }, { report_for: issue.id, by: "factory" });
  }
}
