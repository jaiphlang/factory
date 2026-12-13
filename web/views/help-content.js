// The Help page's content as plain data, so it can be searched without the
// DOM: { id, title, kind, entries }. An entry has a title and either `lines`
// (Markdown for prose()), a `value` (a fact) or a `key` (a shortcut).

// The line on the Floor, New to Closed. Shipping is the Ready to ship panel,
// not a station.
const STAGES = [
  ["New", "Every request starts here, from the UI, the API, the drop folder, a submitted patch, an import or an audit."],
  ["Triage", "Reads each request against the backlog and rates its safety from 1 to 10. It can plan the request as one issue, split it into several, or fold it into an issue that has not been built yet."],
  ["Plan", "A plan waits for you when its safety is below the minimum in Settings; a safer plan goes on by itself. You can approve it, answer questions, or ask for changes."],
  ["Build", "An agent works in a throwaway copy and leaves one git patch, with its confidence in it. It runs the tests that cover the change, never the whole suite."],
  ["Review", "A second agent reads the builder's patch while it is fresh, scores its quality and answers approve, reject, or unsure. When the gates ask, the patch waits for you here, and you approve it here."],
  ["Integrate", "The merge queue. Approved patches are replayed onto the newest code, a conflict is resolved by an agent, the full tests run once, and each passing patch lands as one commit in the factory copy. The issue is Done; Undo takes it out again."],
  ["Done", "Landed issues from the last 7 days. Ready to ship on the Floor lists what the next ship carries."],
  ["Closed", "Rejected, undone, split or folded, from the last 7 days."],
];

// Only fields that are safe to show: no tokens, no commands, no environment.
function configFacts(status) {
  const policy = status.policy;
  const tiers = Object.entries(status.usage?.last?.tiers ?? {}).map(([tier, agent]) => `${tier}: ${agent ? agent.replace(":", " ") : "none"}`);
  const facts = [
    ["Version", status.version || "unknown"],
    ["Project", status.project || "unknown"],
    ["Base branch", status.base_branch],
    ["Isolation", status.isolation],
    ["Agents by tier", tiers.length ? tiers.join(", ") : "not checked yet"],
    ["Landing without you", policy.auto_land === "low" ? `from safety ${policy.min_safety} up, at most ${policy.auto_land_max_lines} lines` : "off"],
    ["Parallel builds", String(policy.max_parallel_builds)],
    ["Agent runs per day", String(policy.max_runs_per_day)],
    ["Review fixes", String(policy.max_review_fixes)],
    ["Scores", `confidence ${policy.min_confidence} and quality ${policy.min_quality} or more land without you; below quality ${policy.rebuild_below_quality}, built again`],
    ["Overridden on this machine", (status.overrides ?? []).join(", ") || "none"],
  ];
  return facts.map(([title, value]) => ({ title, value }));
}

function faqEntries(status) {
  const policy = status.policy;
  const flows = status.flows || ".jaiph/factory/flows";
  const tick = "`";
  const code = (text) => tick + text + tick;
  const extra = policy.sensitive_paths.length ? `, and your own list: ${policy.sensitive_paths.map(code).join(", ")}` : "";
  const entry = (title, lines) => ({ title, lines });
  return [
    entry("From request to patch", [
      "Every build happens in a throwaway copy and leaves one git patch. Nothing an agent writes reaches the repository directly.",
      "",
      "The order is Build → Review → Integrate.",
      "",
      "- **Build** writes the patch and runs the tests that cover it.",
      "- **Agent review** reads the builder's patch right after the build, several at a time: a second agent recommends approve, reject, or unsure. A rejected patch goes back to the builder with the reviewer's notes. When the gates ask, the patch waits for you in Review.",
      "- **Integrate** is the merge queue. It replays approved patches onto the newest commit, resolves a conflict with an agent, runs the full tests once, and lands each passing patch as one commit in the factory copy. A failing patch goes back to the builder with the output. If resolving a conflict changed a patch's own lines, it goes back to Review instead.",
      "- The Patch panel shows the builder's excerpts above the full diff. An older patch still shows the marked files first.",
      "",
      "You can download any issue's patch from its page.",
      "",
      "Triage reads each request against the backlog, like a product owner. It can plan it as one issue, **split** it into several (optionally ordered: one waits until another is done), or **fold** it into an issue that has not been built yet by rewriting that issue's plan. Every resulting plan goes through the plan gate by its own safety.",
      "",
      `Name other issues by id, such as ${code("I-0042")}, in a request, feedback or a note. Triage and build read them as context: title, state, whether they were reverted, and their plan. On an issue's page, ids link to those issues.`,
      "",
      "Drop or paste images into a request, an answer or a note. Agents get them as read-only files. Where the browser supports speech recognition, the mic button dictates into the field.",
    ]),
    entry("Landing without you", [
      "Only when **all** of these hold. None is decided by an agent except the recommendation, which can only say no.",
      "",
      `- Landing without you is on (currently: **${policy.auto_land === "low" ? `on from safety ${policy.min_safety} up` : "off"}**).`,
      `- Triage rated the issue **${policy.min_safety}** or higher on the 1-10 safety scale (the minimum in Settings).`,
      "- The reviewing agent recommends **merge**.",
      `- The builder's confidence is at least **${policy.min_confidence}** and the reviewer's quality at least **${policy.min_quality}**, when the workflows score them.`,
      "- The tests that cover the change did not **fail** in the build (a skip waits for Integrate). Integrate still runs the full tests before anything lands.",
      `- The patch changes at most **${policy.auto_land_max_lines}** lines.`,
      `- It touches no sensitive path: CI configuration, Dockerfiles, dependency manifests and lockfiles, ${code(".env")} files, anything under ${code(".jaiph/")}${extra}.`,
      "- The issue did not come from an outside author the import did not mark as trusted, directly, folded in by triage, or referenced by id.",
      "",
      "Anything else waits for you, with the reasons listed on the issue. The review card leads with the agent's recommendation; a reject recommendation keeps Approve inactive until you check **Ignore recommended rejection**. What you approve is the exact change. If newer code changes only the lines around it, your approval stands. If its own lines change, an agent reviews it again. A landed issue has an **Undo** button that takes it out again.",
      "",
      `**Scores.** The builder rates its confidence in the patch from 1 to 10 (a guess about what you want caps it at 5), and the reviewer rates its quality: correctness, tests, fit, docs and scope. Each comes with a note. When the builder's doubt is about the requirements, the issue asks you first, with its guesses as the question. Below quality **${policy.rebuild_below_quality}** the patch goes back to build with the reviewer's notes. A score missing from an answer is *not scored* and waits for you. Scores only add reasons to wait; set them under Settings, Landing without you, where a table per score band shows how they turned out.`,
    ]),
    entry("Where the work lands", [
      `The factory never commits to the checkout you work in; shipping only fast-forwards it. It keeps its own copy and commits there on ${code(status.base_branch)}:`,
      "",
      "```",
      status.clone.path,
      "```",
      "",
      `Get the commits with ${code(`git pull <that path> ${status.base_branch}`)}, or the **Ship** button on the Floor page. It runs your repository's ${code("ship")} flow: by default a fast-forward of your checkout, only when it is clean and on that branch, plus any steps you add, such as a restart or a deploy. A Ship schedule runs it too; nothing ships by itself after a landing. Shipping is the Ready to ship panel, not a station of the line. The clone takes your new commits by itself before Integrate runs.`,
    ]),
    entry("Workflows and skills live in your repository", [
      `The factory runs the workflows in ${code(flows)}, which this repository owns (${code("jaiph-factory init")} copies the defaults to ${code(".jaiph/factory/flows")}; the ${code("flows")} setting in factory.json can name another directory). On its first start the factory files a workflow edit that adapts them to the repository.`,
      "",
      `- **Agents working on issues cannot change them.** A patch that touches ${code(".jaiph/")} is refused.`,
      `- **You can**, on the Flows page: by hand, or with a prompt. A prompted edit may read the whole repository and change only ${code(".jaiph/")}, and it always needs your approval.`,
      `- **An edit goes live only if it is valid:** the files compile, ${code("factory.jh")} still has every def the factory calls with the same parameters, and the flow tests pass.`,
      "- **Skills** are instructions you give agents per step, on the Skills page. They are protected the same way.",
      "",
      "Upgrading the factory does not change your copies. When a newer factory ships a changed workflow file, the Flows page says so and lets you load it into the editor to review.",
    ]),
    entry("The ledger", [
      "The factory's only database is a folder of open files you can read, search and diff:",
      "",
      "```",
      status.ledger,
      "```",
      "",
      `- ${code("issues/I-0001.md")}: one Markdown file per issue, with its request, plan and conversation.`,
      `- ${code("history.csv")}, ${code("runs.csv")}, ${code("dispatch.csv")}: append-only logs of state changes, runs, and what the factory started.`,
      `- ${code("patches/")}: each issue's current patch.`,
      `- ${code("state.json")}: pause, runs in flight, and child tokens.`,
      "",
      "Agents never see this folder.",
    ]),
    entry("Isolation and usage", [status.isolation === "docker"
      ? "This factory runs with **Docker isolation**. Agents run in a container that sees the repository **read-only**, can write only to a scratch directory and the run journal, and holds the Claude credential. The scripts that commit run outside it, without that credential. The container has outbound network access."
      : `This factory runs **on the host**: agents run as you, with your permissions. The patch rules are still enforced, but nothing stops an agent process from touching other files on this machine. Start with ${code("--isolation docker")} to sandbox them.`,
      "",
      `Before starting agent work the factory asks the workflows whether an agent has capacity: ${code("capacity")} reads Claude's usage and Cursor's login on this machine, and ${code(`${flows}/lib/agents.jh`)} decides which agent takes each tier of work and up to what usage. When none can, it holds the line: runs in flight finish, nothing new starts, and it checks again every ten minutes. A run that stops on a usage limit goes back in line instead of failing.${policy.usage_gate ? "" : " **The gate is currently off.**"}`,
    ])
  ];
}

export function helpSections(status, commands, isMac, keyLabel) {
  return [
    { id: "shortcuts", title: "Keyboard shortcuts", kind: "keys",
      entries: commands.filter((command) => command.keys).map((command) => ({ title: command.label, key: keyLabel(command, isMac) })) },
    { id: "stages", title: "Pipeline stages", kind: "steps", entries: STAGES.map(([title, text]) => ({ title, lines: [text] })) },
    { id: "config", title: "Version and config", kind: "facts", entries: configFacts(status) },
    { id: "faq", title: "FAQ and troubleshooting", kind: "faq", entries: faqEntries(status) },
  ];
}

const textOf = (entry) => [entry.title, entry.value, entry.key, ...(entry.lines ?? [])].filter(Boolean).join(" ").toLowerCase();

// Sections with only the entries that contain every word of `query`
// (case-insensitive); a section with none left is dropped. A section whose
// title matches keeps all its entries.
export function filterSections(sections, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return sections;
  const out = [];
  for (const section of sections) {
    const heading = section.title.toLowerCase();
    const entries = words.every((word) => heading.includes(word)) ? section.entries : section.entries.filter((entry) => {
      const text = `${heading} ${textOf(entry)}`;
      return words.every((word) => text.includes(word));
    });
    if (entries.length) out.push({ ...section, entries });
  }
  return out;
}
