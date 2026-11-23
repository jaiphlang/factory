// Help: how this factory decides things, with its current settings filled in.

import { api } from "../lib/api.js";
import { h } from "../lib/dom.js";
import { prose } from "../lib/format.js";
import { keyLabel, isMac } from "../lib/shortcuts.js";
import { hooks, paint, ui } from "../lib/state.js";

export async function helpView() {
  const status = await api("/status");
  ui.status = status;
  paint([status.policy, status.isolation, status.base_branch, status.clone.path, status.ledger], () => {
    const policy = status.policy;
    const tick = "`";
    const code = (text) => tick + text + tick;
    // One accordion: the browser keeps a single section open (shared name).
    const section = (title, lines) => h("details", { class: "panel help-section", name: "help" }, h("summary", {}, title), prose(lines.join("\n")));
    const extra = policy.sensitive_paths.length ? `, and your own list: ${policy.sensitive_paths.map(code).join(", ")}` : "";
    return [
      h("div", { class: "head" }, h("div", {}, h("h1", {}, "Help"), h("p", {}, "An orchestration layer for agents: orchestration, human\u2013agent communication, progress tracking. How this factory decides things."))),
      h("div", { class: "stack" },
        section("From request to patch", [
          "Every build happens in a throwaway clone and leaves one git patch. Nothing an agent writes reaches the repository directly.",
          "",
          "- **Build** writes the patch, moves it onto the newest commit, and runs the check command on it.",
          "- **Agent review** starts as soon as a patch is built, several at a time: a second agent recommends merge, reject, or unsure. A rejected patch first goes back to the builder with the reviewer's notes.",
          "- **Merge** replays the patch on the newest commit and reruns the check, one issue at a time. An agent is called only when the replay conflicts: it resolves them, and the reviewer looks at the combined change.",
          "- The reviewing agent also marks the key changed files; the Patch panel shows them first, each with its reason.",
          "- **Land** is a script with no agent. It commits the reviewed patch to the factory's clone.",
          "",
          "You can download any issue's patch from its page.",
          "",
          "Triage reads each request against the backlog, like a product owner. It can plan it as one issue, **split** it into several (optionally ordered: one waits until another is done), or **fold** it into an issue that has not been built yet by rewriting that issue's plan. Every resulting plan goes through the plan gate by its own risk.",
          "",
          `Name other issues by id, such as ${code("I-0042")}, in a request, feedback or a note. Triage and build read them as context: title, state, whether they were reverted, and their plan. On an issue's page, ids link to those issues.`,
          "",
          "Drop or paste images into a request, an answer or a note. Agents get them as read-only files. Where the browser supports speech recognition, the mic button dictates into the field.",
        ]),
        section("Merging without you", [
          "Only when **all** of these hold. None is decided by an agent except the recommendation, which can only say no.",
          "",
          `- Merging without you is on (currently: **${policy.auto_merge === "low" ? `on up to risk ${policy.risk_threshold}` : "off"}**).`,
          `- Triage rated the issue **${policy.risk_threshold}** or lower on the 1-10 risk scale (the threshold in Settings).`,
          "- The reviewing agent recommends **merge**.",
          "- The check command **passes** on the patch replayed on the newest commit.",
          `- The patch changes at most **${policy.auto_merge_max_lines}** lines.`,
          `- It touches no sensitive path: CI configuration, Dockerfiles, dependency manifests and lockfiles, ${code(".env")} files, anything under ${code(".jaiph/")}${extra}.`,
          "- The issue did not come from a tracker author who is not on the connector's trusted list, directly, folded in by triage, or referenced by id.",
          "",
          "Anything else waits for you, with the reasons listed on the issue. The review card leads with the agent's recommendation; a reject recommendation keeps Approve inactive until you check **Ignore recommended rejection**. What you approve is the exact change: if the patch has to be replayed on newer code and its content changes, it comes back to you. A landed issue has an **Undo** button that adds a revert commit.",
        ]),
        section("Where the work lands", [
          `The factory never writes to the checkout you work in. It keeps its own clone and commits there on ${code(status.base_branch)}:`,
          "",
          "```",
          status.clone.path,
          "```",
          "",
          `Get the commits with ${code(`git pull <that path> ${status.base_branch}`)}, or the **Pull into my checkout** button on the Floor page (fast-forward only, and only when your checkout is clean). The clone takes your new commits by itself before each merge.`,
        ]),
        section("Workflows and skills live in your repository", [
          `The factory runs the workflows in ${code(status.flows)}, which this repository owns (${code("jaiph-factory init")} copies the defaults to ${code(".jaiph/factory/flows")}; the ${code("flows")} setting in factory.json can name another directory). On its first start the factory files a workflow edit that adapts them to the repository.`,
          "",
          `- **Agents working on issues cannot change them.** A patch that touches ${code(".jaiph/")} is refused.`,
          `- **You can**, on the Flows page: by hand, or with a prompt. A prompted edit may read the whole repository and change only ${code(".jaiph/")}, and it always needs your approval.`,
          `- **An edit goes live only if it is valid:** the files compile, ${code("factory.jh")} still has every def the factory calls with the same parameters, and the flow tests pass.`,
          "- **Skills** are instructions you give agents per step, on the Skills page. They are protected the same way.",
          "",
          "Upgrading the factory does not change your copies. When a newer factory ships a changed workflow file, the Flows page says so and lets you load it into the editor to review.",
        ]),
        section("The ledger", [
          "The factory's only database is a folder of open files you can read, search and diff:",
          "",
          "```",
          status.ledger,
          "```",
          "",
          `- ${code("issues/I-0001.md")}: one Markdown file per issue, with its request, plan and conversation.`,
          `- ${code("history.csv")}, ${code("runs.csv")}, ${code("dispatch.csv")}: append-only logs of state changes, runs, and what the factory started.`,
          `- ${code("patches/")}: each issue's current patch.`,
          `- ${code("state.json")}: settings changed in the UI and runs in flight.`,
          "",
          "Agents never see this folder.",
        ]),
        section("Isolation and usage", [status.isolation === "docker"
          ? "This factory runs with **Docker isolation**. Agents run in a container that sees the repository **read-only**, can write only to a scratch directory and the run journal, and holds the Claude credential. The scripts that commit run outside it, without that credential. The container has outbound network access."
          : `This factory runs **on the host**: agents run as you, with your permissions. The patch rules are still enforced, but nothing stops an agent process from touching other files on this machine. Start with ${code("--isolation docker")} to sandbox them.`,
          "",
          `Before starting agent work the factory asks the workflows whether an agent has capacity: ${code("capacity")} reads Claude's usage and Cursor's login on this machine, and ${code(`${status.flows}/agents.jh`)} decides which agent takes each tier of work and up to what usage. When none can, it holds the line: runs in flight finish, nothing new starts, and it checks again every ten minutes. A run that stops on a usage limit goes back in line instead of failing.${policy.usage_gate ? "" : " **The gate is currently off.**"}`,
        ])),
      h("details", { class: "panel help-section" }, h("summary", {}, "Shortcuts"),
        h("ul", { class: "plain-list keys" }, hooks.commands.filter((command) => command.id !== "close")
          .map((command) => h("li", {}, h("span", {}, command.label), h("kbd", { class: "key-hint" }, keyLabel(command, isMac)))))),
    ];
  });
}
