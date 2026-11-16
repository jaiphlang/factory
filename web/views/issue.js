// One issue: the decision that is yours (if any), then everything that
// happened to it in one timeline: state changes, the conversation, and every
// run, each of which opens to show its steps.

import { api, attempt } from "../lib/api.js";
import { imageField } from "../lib/attach.js";
import { h } from "../lib/dom.js";
import { ago, chip, clock, diffView, prose, riskChip, runChip, SEVERITY_TONE, span, STATE, stateChip, took } from "../lib/format.js";
import { hooks, paint, ui, view } from "../lib/state.js";
import { banners } from "./chrome.js";
import { issueItem } from "./parts.js";

// Steps of the runs a human opened, by run key.
const stepsOf = new Map();

function decision(issue) {
  const act = (action, extra = {}, done) => attempt(() => api(`/issues/${issue.id}/action`, { action, ...extra }), done);
  const note = (key, placeholder) => imageField({ "data-keep": `${issue.id}-${key}`, id: `note-${key}`, placeholder });
  const read = (key) => view.querySelector(`#note-${key}`)?.value ?? "";
  const card = (title, lead, ...body) => h("section", { class: "panel decision" }, h("h2", {}, title), h("p", {}, lead), body);
  const buttons = (...list) => h("div", { class: "row", style: "margin-top:10px" }, list);

  switch (issue.state) {
    case "proposed":
      return card(
        issue.type === "flows" ? "Let an agent adapt the workflows?" : issue.external ? "Take this issue?" : "Accept this finding?",
        issue.type === "flows"
          ? "The workflows in .jaiph/factory are the defaults. Accept to have an agent adjust them to this repository; it may change only .jaiph/, and its patch comes back to you. Dismiss to keep the defaults."
          : issue.external
            ? "This was imported from a tracker and its author is not on the connector's trusted list. Accept it to have an agent plan it, or dismiss it."
            : "An audit filed this. Accept it to have an agent plan a fix, or dismiss it so the same finding is not filed again.",
        note("dismiss", "Optional: why it is dismissed"),
        buttons(h("button", { class: "go", onclick: () => act("accept", {}, "Accepted") }, "Accept"),
          h("button", { class: "danger", onclick: () => act("dismiss", { text: read("dismiss") }, "Dismissed") }, "Dismiss")));
    case "needs_info":
      return card("The agent has a question", issue.question,
        note("answer", "Your answer"),
        buttons(h("button", { class: "go", onclick: () => act("answer", { text: read("answer") }, "Answer sent") }, "Send answer"),
          h("button", { class: "danger", onclick: () => act("reject", {}, "Rejected") }, "Reject issue")));
    case "plan_review":
      return card("Approve this plan?", `Triage rated this ${issue.risk} risk. Edit the plan if you want, then approve it; or send it back with feedback.`,
        h("label", { for: "plan-edit" }, "Plan"),
        h("textarea", { id: "plan-edit", "data-keep": `${issue.id}-plan`, style: "min-height:260px", value: issue.plan }),
        h("div", { class: "field" }, h("label", { for: "note-revise" }, "Feedback for a new plan"), note("revise", "What should the plan do differently?")),
        buttons(h("button", { class: "go", onclick: () => act("approve_plan", { plan: view.querySelector("#plan-edit").value }, "Plan approved") }, "Approve plan"),
          h("button", { onclick: () => act("revise_plan", { text: read("revise") }, "Sent back") }, "Send back with feedback"),
          h("button", { class: "danger", onclick: () => act("reject", { text: read("revise") }, "Rejected") }, "Reject issue")));
    case "review": {
      const flows = issue.type === "flows";
      const review = issue.review ?? {};
      const checkOk = issue.patch?.check === "passed" || flows;
      return card("Merge this patch?",
        flows
          ? "This patch changes the factory's own workflows, so it always comes to you. It is validated when it lands, and refused if it fails."
          : `Approving commits this exact patch to ${issue.base_branch} in the factory's clone. If it has to be replayed on newer code and comes out different, it returns to you.`,
        issue.merge?.reasons?.length ? h("div", { class: "bubble" }, h("header", {}, "Why it was not merged automatically"), h("ul", { style: "margin:0;padding-left:18px" }, issue.merge.reasons.map((reason) => h("li", {}, reason)))) : null,
        review.recommendation ? h("div", { class: "bubble agent" },
          h("header", {}, "The reviewing agent recommends ", chip(review.recommendation, review.recommendation === "merge" ? "ok" : review.recommendation === "reject" ? "bad" : "you")),
          prose(review.summary), review.notes ? prose(review.notes) : null,
          review.conflicts === "resolved" ? h("p", { style: "margin:8px 0 0" }, chip("conflicts were resolved by an agent", "you")) : null) : null,
        h("div", { class: "field" }, note("changes", "Requested changes (needed to send it back)")),
        buttons(h("button", { class: "go", disabled: !checkOk, title: checkOk ? null : "The check command does not pass on this patch", onclick: () => act("approve", {}, "Approved") }, "Approve and merge"),
          h("button", { onclick: () => act("request_changes", { text: read("changes") }, "Sent back to build") }, "Request changes"),
          h("button", { class: "danger", onclick: () => act("reject", { text: read("changes") }, "Rejected") }, "Reject")));
    }
    case "attention": {
      const stage = { queued: "Triage", ready: "The build", built: "Review & merge", approved: "Landing" }[issue.failed_from] ?? "A run";
      return h("section", { class: "panel decision" }, h("h2", {}, `${stage} did not finish`),
        h("pre", { class: "out" }, issue.error),
        issue.patch ? h("div", { class: "field" }, h("label", { for: "note-changes" }, "Or send it back to the builder with instructions"), note("changes", "What should the builder do differently?")) : null,
        buttons(h("button", { class: "go", onclick: () => act("retry", {}, "Retrying") }, "Retry"),
          issue.patch ? h("button", { onclick: () => act("request_changes", { text: read("changes") }, "Sent back to build") }, "Send back to build") : null,
          issue.failed_from === "ready" ? h("button", { onclick: () => act("retry", { fresh: true }, "Retrying from a clean base") }, "Retry from a clean base") : null,
          h("button", { class: "danger", onclick: () => act("reject", {}, "Rejected") }, "Reject issue")));
    }
    case "done":
      return h("section", { class: "panel" },
        h("div", { class: "row between" },
          h("span", {}, chip("landed", "ok"), " Commit ", h("code", {}, String(issue.commit).slice(0, 12)), ` on ${issue.base_branch} in the factory's clone, `,
            issue.merge?.auto ? "merged without review (low risk, agent recommended it, guardrails passed)." : "after your approval."),
          h("button", { class: "danger small", title: "Adds a revert commit; history is kept", onclick: () => act("undo", {}, "Reverting") }, "Undo")));
    case "reverted":
      return h("section", { class: "panel" }, chip("reverted"), " Landed as ", h("code", {}, String(issue.commit).slice(0, 12)), ", then reverted by ", h("code", {}, String(issue.reverted_by).slice(0, 12)), ".");
    case "split": {
      const children = issue.related.children;
      const folded = children.filter((child) => child.parent !== issue.id);
      return h("section", { class: "panel decision" },
        h("h2", {}, folded.length === children.length ? "Folded into other work" : "Split into separate issues"),
        h("p", {}, "Triage read this request against the backlog and placed it in these issues. Each plan goes through the plan gate on its own."),
        h("div", { class: "list" }, children.map(issueItem)));
    }
    case "rejected":
      return h("section", { class: "panel" }, h("div", { class: "row between" }, h("span", { class: "muted" }, "This issue was rejected."),
        h("button", { class: "small", onclick: () => act("reopen", {}, "Reopened") }, "Reopen")));
    default:
      return issue.cancellable
        ? h("section", { class: "panel" }, h("div", { class: "row between" }, h("span", { class: "row" }, stateChip(issue.state), h("span", { class: "muted" }, "An agent is working on this.")),
            h("button", { class: "danger small", onclick: () => act("cancel", {}, "Cancel requested") }, "Cancel run")))
        : null;
  }
}

// A run in the timeline. It opens to show its steps, loaded on first use.
function runCard(run) {
  const summary = run.summary;
  const href = run.key ? `#/run/${encodeURIComponent(run.key)}` : null;
  const steps = run.key ? stepsOf.get(run.key) : null;
  const facts = summary
    ? [summary.ended_at ? span(summary.started_at, summary.ended_at) : "running", `${summary.steps} step(s)`, summary.prompts ? `${summary.prompts} prompt(s)` : "", summary.failed_steps ? `${summary.failed_steps} failed` : ""].filter(Boolean).join(" · ")
    : "not on disk yet";
  return h("details", { class: "run-card", open: Boolean(ui.openRuns[run.run_id]), ontoggle: (event) => {
    const open = event.target.open;
    if (Boolean(ui.openRuns[run.run_id]) === open) return;
    ui.openRuns[run.run_id] = open;
    if (open && run.key && !stepsOf.has(run.key)) {
      api(`/runs/${encodeURIComponent(run.key)}`).then((detail) => {
        stepsOf.set(run.key, detail.steps);
        hooks.refresh(true);
      }).catch(() => {});
    }
  } },
    h("summary", {}, h("strong", { class: "mono" }, run.def), runChip(summary?.status ?? run.status), h("span", { class: "muted" }, facts)),
    h("div", { class: "inner" },
      steps
        ? steps.map((step) => {
            const tone = step.status === null ? "run" : step.status === 0 ? "ok" : "bad";
            return h("div", { class: "step", style: `padding-left:${8 + step.depth * 14}px` },
              h("span", { class: `mark ${tone}` }, { ok: "✓", bad: "✗", run: "●" }[tone]), h("span", { class: `kind ${step.kind}` }, step.kind),
              h("span", { class: "name" }, step.name), h("span", { class: "took" }, took(step.elapsed_ms)));
          })
        : h("p", { class: "muted", style: "margin:6px" }, run.key ? "Loading steps…" : "The run's journal is not on disk yet."),
      href ? h("p", { style: "margin:6px 6px 0" }, h("a", { href }, "Open the run: output, graph, log and artifacts")) : null));
}

// Links to the issues triage connected this one to.
function related(issue) {
  const { parent, after, blocks } = issue.related;
  const link = (other) => h("a", { href: `#/issue/${other.id}` }, other.id, " ", other.title);
  const parts = [
    parent ? h("span", {}, h("span", { class: "muted" }, "Split from "), link(parent)) : null,
    after ? h("span", {}, h("span", { class: "muted" }, "Built after "), link(after), " ", stateChip(after.state)) : null,
    blocks.length ? h("span", {}, h("span", { class: "muted" }, "Then "), blocks.map((other, index) => [index ? ", " : "", link(other)])) : null,
    issue.untrusted ? h("span", {}, chip(`includes untrusted input from ${issue.untrusted}`, "you")) : null,
  ].filter(Boolean);
  return parts.length ? h("div", { class: "related" }, parts) : null;
}

// State changes, messages and runs, oldest first.
function timeline(issue) {
  const entries = [
    ...issue.history.map((entry, index) => ({ at: entry.at, order: index, kind: "state", entry })),
    ...issue.thread.map((entry, index) => ({ at: entry.at, order: index, kind: "message", entry })),
    ...issue.runs.map((entry, index) => ({ at: entry.started_at, order: index, kind: "run", entry })),
  ].sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? -1 : 1));
  return h("ul", { class: "feed" }, entries.map(({ kind, entry }) => {
    if (kind === "run") return h("li", {}, h("span", { class: "pin run" }), h("div", {}, h("time", {}, clock(entry.started_at)), runCard(entry)));
    if (kind === "message") {
      return h("li", {}, h("span", { class: `pin ${entry.by === "agent" ? "agent" : "you"}` }),
        h("div", {}, h("time", {}, clock(entry.at)),
          h("div", { class: `bubble ${entry.by === "agent" ? "agent" : ""}` }, h("header", {}, `${entry.by} · ${entry.kind}`), prose(entry.text))));
    }
    const [label, tone] = STATE[entry.to] ?? [entry.to, ""];
    return h("li", {}, h("span", { class: `pin ${tone}` }),
      h("div", { class: "what" }, h("strong", {}, label), entry.note ? ` · ${entry.note}` : "", h("span", { class: "muted" }, ` · ${entry.by} · `), h("time", {}, clock(entry.at))));
  }));
}

export async function issueView(id) {
  const issue = await api(`/issues/${id}`);
  const patch = issue.has_patch ? await api(`/issues/${id}/patch`) : null;
  ui.status = await api("/status");
  paint([issue, patch?.length, ui.openRuns, [...stepsOf.keys()], ui.status.setup, ui.status.usage.state, ui.status.usage.probing, ui.status.paused], () => {
    const facts = issue.patch;
    const comment = () => attempt(() => api(`/issues/${issue.id}/action`, { action: "comment", text: view.querySelector("#note-comment").value })
      .then(() => { view.querySelector("#note-comment").value = ""; }), "Note added");
    return [
      h("div", { class: "head" },
        h("div", {},
          h("div", { class: "crumbs" }, h("a", { href: "#/issues" }, "Issues"), "/", h("span", { class: "mono" }, issue.id)),
          h("h1", {}, issue.title),
          h("div", { class: "row", style: "margin-top:8px" }, stateChip(issue.state),
            issue.type === "flows" ? chip("workflow edit", "agent") : null,
            issue.kind ? chip(issue.kind) : null,
            riskChip(issue.risk),
            issue.severity ? chip(`${issue.severity} severity`, SEVERITY_TONE[issue.severity]) : null,
            issue.external?.url ? h("a", { href: issue.external.url, target: "_blank", rel: "noopener noreferrer" }, `${issue.external.type} #${issue.external.id}`) : chip(issue.source),
            h("span", { class: "muted" }, `opened ${ago(issue.created_at)}`)),
          related(issue))),
      banners(),
      decision(issue),
      h("div", { class: "grid cols-2" },
        h("div", { class: "stack" },
          facts ? h("section", { class: "panel" },
            h("div", { class: "row between", style: "margin-bottom:8px" }, h("h2", {}, "Patch"),
              h("a", { class: "button small", href: `/api/issues/${issue.id}/patch`, download: `${issue.id}.patch` }, "Download .patch")),
            h("div", { class: "row" },
              chip(`${facts.files} file(s)`), chip(`+${facts.insertions}`, "ok"), chip(`−${facts.deletions}`, "bad"),
              chip(`check ${facts.check}`, facts.check === "passed" ? "ok" : "you"),
              issue.review ? chip(`agent: ${issue.review.recommendation}`, issue.review.recommendation === "merge" ? "ok" : "you") : chip("not reviewed yet"),
              h("span", { class: "mono muted" }, `on ${String(facts.base_sha).slice(0, 10)}`)),
            issue.review && issue.state !== "review" ? h("div", { style: "margin-top:10px" }, prose(issue.review.summary)) : null,
            patch !== null ? diffView(patch, { key: `${issue.id}:${facts.id}`, load: (path) => api(`/issues/${issue.id}/file?path=${encodeURIComponent(path)}`) }) : null) : null,
          issue.plan && issue.state !== "plan_review" && issue.type !== "flows" ? h("section", { class: "panel" }, h("h2", {}, "Plan"), prose(issue.plan)) : null,
          h("section", { class: "panel" }, h("h2", {}, issue.type === "flows" ? "Instruction" : "Request"),
            issue.body ? prose(issue.body) : h("p", { class: "muted", style: "margin:0" }, "No details given."))),
        h("section", { class: "panel" }, h("h2", {}, `History (${issue.runs.length} run${issue.runs.length === 1 ? "" : "s"})`),
          timeline(issue),
          h("div", { class: "field" },
            imageField({ id: "note-comment", "data-keep": `${issue.id}-comment`, style: "min-height:60px", placeholder: "Add a note. Triage reads your notes the next time it plans this issue." }),
            h("div", { style: "margin-top:8px" }, h("button", { class: "small", onclick: comment }, "Add note"))))),
    ];
  });
}
