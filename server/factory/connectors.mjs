// Connectors: issues in from a tracker, and the outcome reported back.

import { nextRun } from "../core/cron.mjs";
import { ActionError } from "../core/errors.mjs";
import { clip } from "../core/text.mjs";

const REPORT_STATES = ["done", "rejected", "reverted"];

export function connectors(factory) {
  return factory.config.connectors.map((connector) => {
    const saved = factory.store.state.connectors[connector.id] ?? {};
    const enabled = saved.enabled ?? connector.enabled;
    const project = connector.project || (connector.type === "github" ? factory.repo.githubProject() : "");
    const next = enabled && !factory.paused ? nextRun(connector.cron) : null;
    return {
      ...connector,
      project,
      enabled,
      next_run_at: next ? next.toISOString() : null,
      last: saved.last ?? null,
      running: factory.store.state.active.some((entry) => entry.connector === connector.id),
    };
  });
}

export function updateConnector(factory, id, { enabled }) {
  if (!factory.config.connectors.some((connector) => connector.id === id)) throw new ActionError(`unknown connector: ${id}`);
  const saved = (factory.store.state.connectors[id] ??= {});
  if (enabled !== undefined) saved.enabled = Boolean(enabled);
  factory.store.saveState();
}

export async function runConnector(factory, connector, by) {
  if (connector.running) throw new ActionError(`${connector.id} is already importing`);
  if (!connector.project) throw new ActionError(`connector "${connector.id}" has no project: set "project" in factory.json, or add a GitHub origin to your checkout`);
  return factory.dispatch("import_issues", { connector: connector.type, project: connector.project, filter: connector.label }, { connector: connector.id, by });
}

// Files each issue the factory has not seen, for triage. An issue is text
// written by someone else: unless its author is on the connector's trusted
// list it is marked untrusted, and its patch never merges without a human.
export function settleImport(factory, entry, run, status, text) {
  const connector = factory.connectors().find((item) => item.id === entry.connector);
  const saved = (factory.store.state.connectors[entry.connector] ??= {});
  const last = { at: new Date().toISOString(), run_id: entry.run_id, status, found: 0, filed: 0, error: "" };
  try {
    if (status !== "succeeded") throw new Error(clip(text, 1500) || `import ${status}`);
    if (!connector) throw new Error("the connector was removed from the config");
    const result = factory.parseResult(run);
    const items = Array.isArray(result.items) ? result.items : [];
    last.found = items.length;
    for (const item of items) {
      const key = `${connector.type}:${result.project}#${item.id}`;
      const seen = factory.store.findIssue((issue) => issue.external?.type === connector.type && issue.external.project === String(result.project) && issue.external.id === String(item.id));
      if (seen) continue;
      const author = String(item.author ?? "");
      const trusted = connector.trusted_authors.includes(author);
      factory.store.createIssue({
        title: item.title || `${connector.type} issue ${item.id}`,
        body: `${item.body || "(The issue has no description.)"}\n\n_Imported from ${item.url || key}, opened by ${author || "unknown"}._`,
        source: connector.type,
        by: "factory",
        external: { connector: connector.id, type: connector.type, project: String(result.project), id: String(item.id), url: String(item.url ?? ""), author, trusted, reported: "" },
      });
      last.filed += 1;
    }
  } catch (error) {
    last.status = "failed";
    last.error = error.message;
  }
  saved.last = last;
  factory.store.saveState();
  factory.log(`${entry.connector} import ${last.status}: ${last.found} issue(s), ${last.filed} new${last.error ? ` (${last.error.split("\n")[0]})` : ""}`);
}

export function reportMessage(factory, issue) {
  if (issue.state === "done" && !issue.commit && issue.delegated) {
    return `Jaiph Factory delegated this issue to the child factory "${issue.delegated.child}", where it was done as ${issue.delegated.issue}, and a maintainer approved the result.`;
  }
  if (issue.state === "done") {
    return `Jaiph Factory landed a change for this issue as commit \`${issue.commit.slice(0, 12)}\` on \`${factory.baseBranch}\` (${issue.merge?.auto ? "merged automatically: risk within the threshold, the reviewing agent recommended it, and the guardrails passed" : "approved by a maintainer"}). It is in the factory's clone and reaches the repository when a maintainer pulls it.${issue.review?.summary ? `\n\n${issue.review.summary}` : ""}`;
  }
  if (issue.state === "reverted") return "The change Jaiph Factory landed for this issue was reverted.";
  const why = [...issue.thread].reverse().find((entry) => ["declined", "rejected", "dismissed"].includes(entry.kind))?.text;
  return `Jaiph Factory is not working on this issue.${why ? `\n\n${why}` : ""}`;
}

// Tells the tracker how an issue ended. Each end state is reported once.
export async function reportOutcomes(factory, issues) {
  for (const issue of issues) {
    const external = issue.external;
    if (!external || !REPORT_STATES.includes(issue.state) || external.reported === issue.state) continue;
    const connector = factory.config.connectors.find((item) => item.id === external.connector);
    // Unreported until the workflows can report it (needsDef in stages.mjs).
    if (connector?.write_back && !factory.needsDef("report_issue")) return;
    external.reported = issue.state;
    factory.store.saveIssue(issue);
    if (!connector || !connector.write_back) continue;
    await factory.dispatch("report_issue", { connector: external.type, project: external.project, external_id: external.id, message: factory.reportMessage(issue) }, { report_for: issue.id, by: "factory" });
  }
}
