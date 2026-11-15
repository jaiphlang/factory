// How issues enter besides the UI, the API and connectors: the drop folder,
// workflow edits by prompt, and the first-start proposal.

import { readFileSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";

import { ActionError } from "../core/errors.mjs";

// What the factory proposes on its first start in a repository.
const ADAPT_TITLE = "Adapt the factory workflows to this repository";
const ADAPT_INSTRUCTION = `The workflows in .jaiph/factory/flows are the factory's defaults, just copied into this repository. Adapt them to this repository.

Look at:
- the agent instructions and contribution docs (AGENTS.md, CLAUDE.md, CONTRIBUTING.md, README);
- how the project is built, tested and linted, and what CI runs;
- where source, tests and documentation live;
- any Jaiph workflows that already exist under .jaiph/ outside .jaiph/factory.

Then adjust the prompts and scripts in .jaiph/factory/flows so the builder, the reviewer and the auditors follow this repository's conventions. For example: name the real test commands and directories in the builder's rules, tell the reviewer what this project's maintainers block, point the docs audit at the real documentation, and drop checks that do not apply here. Where an existing workflow or library in .jaiph/ already does a step well, import and call it instead of duplicating it. Update docs_paths and the schedule arguments in .jaiph/factory/factory.json to match.

Keep the factory's convention:
- every def in the contract keeps its name, parameters, and result fields;
- agent work happens in the scratch clone and leaves a patch; no def commits, pushes, or writes to the workspace except the host defs that already do;
- do not remove or weaken the check command, the reviewing agent, or any refusal.

Keep the change small and say in a comment why each adjustment was made. If the defaults already fit, change nothing and say so.`;

// Any *.md or *.txt file dropped into the inbox folder becomes an issue:
// first line is the title, the rest is the body.
export function ingestDropFolder(factory) {
  const dir = join(factory.store.dir, "inbox");
  for (const name of readdirSync(dir)) {
    if (!/\.(md|txt)$/i.test(name)) continue;
    const path = join(dir, name);
    try {
      const text = readFileSync(path, "utf8");
      const [first, ...rest] = text.split("\n");
      const title = first.replace(/^#+\s*/, "").trim() || name;
      factory.store.createIssue({ title, body: rest.join("\n").trim(), source: "file", by: "file" });
      renameSync(path, join(dir, "processed", `${Date.now()}-${name}`));
    } catch (error) {
      factory.log(`could not ingest ${name}: ${error.message}`);
    }
  }
}

export function createFlowEdit(factory, instruction) {
  const text = String(instruction ?? "").trim();
  if (!text) throw new ActionError("say what should change in the workflows");
  const title = `Edit flows: ${text.split("\n")[0]}`.slice(0, 120);
  // A workflow edit skips triage: the instruction is the plan, and the
  // result always goes to a human.
  return factory.store.createIssue({ title, body: text, source: "flows", state: "ready", type: "flows", plan: text, risk: "high", by: "human" });
}

// On the first start in a repository, propose adapting the default
// workflows to it. It is a proposal: nothing runs until a human accepts,
// and the result is a patch the human reviews like any workflow edit.
export function proposeAdaptation(factory) {
  if (factory.store.state.adapt_proposed || factory.store.listIssues().length) return;
  factory.store.state.adapt_proposed = true;
  factory.store.createIssue({ title: ADAPT_TITLE, body: ADAPT_INSTRUCTION, source: "init", state: "proposed", type: "flows", plan: ADAPT_INSTRUCTION, risk: "high", by: "factory" });
}
