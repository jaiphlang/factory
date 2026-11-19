// One issue: the decision that is yours (if any), then everything that
// happened to it in one timeline: state changes, the conversation, and every
// run, each of which opens to show its steps.

import { api, attempt } from "../lib/api.js";
import { imageField } from "../lib/attach.js";
import { emptyState, h, toast } from "../lib/dom.js";
import { ago, chip, clock, diffView, neighbourNeedsYou, nextNeedsYou, prose, riskChip, runChip, SEVERITY_TONE, span, STATE, stateChip, took } from "../lib/format.js";
import { hooks, paint, ui, view } from "../lib/state.js";
import { banners } from "./chrome.js";
import { annotatedPlan, commandButton, issueItem, keyAttrs } from "./parts.js";

// Steps of the runs a human opened, by run key.
const stepsOf = new Map();
// Runs whose steps could not be loaded, by run key, with the reason.
const stepErrors = new Map();

const NEXT_KEY = "jaiph-next-after-approve";
// Checked "Ignore recommended rejection" boxes, by issue id, so a poll
// redraw does not lock Approve again.
const ignoredReject = new Set();

function wantsNext() {
  try {
    return localStorage.getItem(NEXT_KEY) === "1";
  } catch {
    return false;
  }
}

function nextToggle() {
  return h("label", { class: "check" },
    h("input", { type: "checkbox", checked: wantsNext(), onchange: (event) => {
      try {
        localStorage.setItem(NEXT_KEY, event.target.checked ? "1" : "0");
      } catch {
        // Storage is blocked; the box works for this page only.
      }
    } }),
    "Open next issue that needs me");
}

// Meta chips under the title. Approval states drop the state chip (the
// card already says what to do) and label the rest.
function issueMeta(issue) {
  const approving = issue.state === "review" || issue.state === "plan_review";
  const agent = [issue.tier, issue.effort].filter(Boolean).join(" · ");
  const origin = issue.external?.url
    ? h("a", { href: issue.external.url, target: "_blank", rel: "noopener noreferrer" }, `${issue.external.type} #${issue.external.id}`)
    : issue.source ? chip(approving ? `Created by: ${issue.source}` : issue.source) : null;
  const workflow = issue.type === "flows" ? chip("workflow edit", "agent") : null;
  const severity = issue.severity ? chip(`${issue.severity} severity`, SEVERITY_TONE[issue.severity]) : null;
  const opened = h("span", { class: "muted" }, `opened ${ago(issue.created_at)}`);
  if (approving) {
    return h("div", { class: "row meta" },
      riskChip(issue.risk),
      issue.kind ? chip(`Type: ${issue.kind}`) : null,
      agent ? chip(`Agent: ${agent}`) : null,
      origin, workflow, severity, opened);
  }
  return h("div", { class: "row meta" },
    stateChip(issue.state), workflow,
    issue.kind ? chip(issue.kind) : null,
    riskChip(issue.risk),
    agent ? chip(agent) : null,
    severity, origin, opened);
}

function decision(issue) {
  const act = (action, extra = {}, done) => attempt(() => api(`/issues/${issue.id}/action`, { action, ...extra }), done);
  const note = (key, placeholder) => imageField({ "data-keep": `${issue.id}-${key}`, id: `note-${key}`, placeholder });
  const read = (key) => view.querySelector(`#note-${key}`)?.value ?? "";
  const card = (title, lead, ...body) => h("section", { class: "panel decision" }, h("h2", {}, title), h("p", {}, lead), body);
  // A decision that comes before the build or before the merge says which.
  const kindCard = (kind, kicker, title, lead, ...body) => h("section", { class: `panel decision ${kind}` },
    kicker ? h("div", { class: "kicker" }, chip(kicker, kind === "plan" ? "plan" : "you")) : null, h("h2", {}, title), lead ? h("p", {}, lead) : null, body);
  const buttons = (...list) => h("div", { class: "row actions" }, list);
  // After approving, optionally go straight to the next issue that needs you.
  // The choice is remembered in this browser.
  const andNext = (action, extra, done) => async () => {
    const target = nextNeedsYou(ui.status?.needs_you, issue.id);
    const ok = await act(action, extra(), done);
    if (!ok || !wantsNext()) return;
    if (target) location.hash = `#/issue/${encodeURIComponent(target)}`;
    else {
      // Nothing else waits: say so instead of staying put silently.
      toast(`${done}. Nothing else needs you.`);
      location.hash = "#/floor";
    }
  };

  // Feedback swaps the primary action; a hidden button is also off for the keyboard.
  // `noted()` says whether there is feedback besides the typed text.
  const swapOnFeedback = (field, key, approve, send, noted = () => false) => {
    const sync = () => {
      const typed = read(key).trim() !== "" || noted();
      approve.hidden = typed;
      send.hidden = !typed;
    };
    field.addEventListener("input", sync);
    sync();
    return sync;
  };

  switch (issue.state) {
    case "proposed":
      return card(
        issue.type === "flows" ? "Let an agent adapt the workflows?" : issue.external ? "Take this issue?" : "Accept this finding?",
        issue.type === "flows"
          ? "An agent adjusts the default workflows to this repository and sends you the patch."
          : issue.external
            ? "Imported from a tracker; its author is not trusted."
            : "An audit filed this. Dismissing stops it being filed again.",
        note("dismiss", "Optional: why it is dismissed"),
        buttons(commandButton({ "data-cmd": "accept", "data-primary": "", class: "go", onclick: () => act("accept", {}, "Accepted") }, "Accept", "primary"),
          h("button", { "data-cmd": "dismiss", class: "danger", onclick: () => act("dismiss", { text: read("dismiss") }, "Dismissed") }, "Dismiss")));
    case "needs_info":
      return card("The agent has a question", issue.question,
        note("answer", "Your answer"),
        buttons(commandButton({ "data-cmd": "answer", "data-primary": "", class: "go", onclick: () => act("answer", { text: read("answer") }, "Answer sent") }, "Send answer", "primary"),
          commandButton({ "data-cmd": "reject", class: "danger", onclick: () => act("reject", {}, "Rejected") }, "Reject issue", "issue-reject")));
    case "plan_review": {
      // The plan reads as rendered markdown. Select a phrase and type to
      // comment on it, or press Delete or Backspace to strike it out; the
      // note sits in the right margin. Edit plan swaps in the textarea. The
      // textarea stays mounted (hidden) so a redraw keeps the edits. The
      // previous card is still mounted here, so copy its plan text before
      // data-keep does and draw immediately. A deferred draw left a blank
      // frame in which a key could reject or leave the page.
      const shown = h("div", {});
      const editor = h("textarea", { id: "plan-edit", "data-keep": `${issue.id}-plan`, class: "tall", value: issue.plan });
      const plan = annotatedPlan(issue.id, () => sync());
      let drawn = null;
      const showPlan = () => {
        if (drawn !== editor.value) shown.replaceChildren(plan.render((drawn = editor.value)));
      };
      const toggle = h("button", { class: "small", onclick: () => {
        editor.hidden = !editor.hidden;
        shown.hidden = !editor.hidden;
        toggle.textContent = editor.hidden ? "Edit plan" : "Done";
        if (editor.hidden) {
          showPlan();
          sync();
        }
      } }, "Edit plan");
      editor.hidden = true;
      const feedback = note("revise", "What should the plan do differently?");
      const approve = commandButton({ "data-cmd": "approve", "data-primary": "", ...keyAttrs("primary", "Approve plan"), class: "go purple", onclick: async () => {
        const target = nextNeedsYou(ui.status?.needs_you, issue.id);
        const ok = await act("approve_plan", { plan: editor.value }, "Plan approved");
        if (!ok) return;
        plan.forget();
        if (!wantsNext()) return;
        if (target) location.hash = `#/issue/${encodeURIComponent(target)}`;
        else {
          toast("Plan approved. Nothing else needs you.");
          location.hash = "#/floor";
        }
      } }, "Approve plan", "issue-approve");
      const send = commandButton({ "data-cmd": "send-back", "data-primary": "", class: "go", onclick: async () => {
        if (await act("revise_plan", { text: plan.toText(read("revise")) }, "Sent back")) plan.forget();
      } }, "Send feedback", "primary");
      const sync = swapOnFeedback(feedback, "revise", approve, send, () => plan.annotations().length > 0);
      const previous = view.querySelector("#plan-edit");
      if (previous?.dataset.keep === `${issue.id}-plan`) editor.value = previous.value;
      showPlan();
      sync();
      return kindCard("plan", null, "Approve this plan?", "",
        h("div", { class: "row end heading" }, toggle), shown, editor,
        h("div", { class: "field" }, h("label", { for: "note-revise" }, "Feedback for a new plan"), feedback),
        buttons(approve, send,
          commandButton({ "data-cmd": "reject", class: "danger", onclick: async () => {
            if (await act("reject", { text: plan.toText(read("revise")) }, "Rejected")) plan.forget();
          } }, "Reject issue", "issue-reject"),
          nextToggle()));
    }
    case "review": {
      const flows = issue.type === "flows";
      const review = issue.review ?? {};
      const rec = review.recommendation;
      const checkOk = issue.patch?.check === "passed" || flows;
      const feedback = note("changes");
      const approve = commandButton({ "data-cmd": "approve", "data-primary": "", ...keyAttrs("primary", "Approve and merge"), class: "go", onclick: andNext("approve", () => ({}), "Approved") }, "Approve and merge", "issue-approve");
      const send = commandButton({ "data-cmd": "send-back", "data-primary": "", class: "go", onclick: () => act("request_changes", { text: read("changes") }, "Sent back to build") }, "Request changes", "primary");
      const blocked = rec === "reject";
      if (blocked) approve.disabled = !ignoredReject.has(issue.id);
      const ignore = blocked
        ? h("label", { class: "check ignore-reject" },
            h("input", { type: "checkbox", checked: ignoredReject.has(issue.id), onchange: (event) => {
              if (event.target.checked) ignoredReject.add(issue.id);
              else ignoredReject.delete(issue.id);
              approve.disabled = !event.target.checked;
            } }),
            "Ignore recommended rejection")
        : null;
      const sync = swapOnFeedback(feedback, "changes", approve, send);
      // The page restores kept drafts after it builds the card.
      setTimeout(sync, 0);
      const recTone = rec === "merge" ? "ok" : rec === "reject" ? "bad" : "you";
      return kindCard("merge", null, "Merge this patch?", "",
        rec ? h("header", { class: "rec" },
          chip(`Recommended: ${rec}`, recTone),
          prose(review.summary), review.notes ? prose(review.notes) : null,
          review.conflicts === "resolved" ? h("p", { class: "after" }, chip("conflicts were resolved by an agent", "you")) : null) : null,
        issue.merge?.reasons?.length ? h("div", { class: "why" },
          h("h3", {}, "Why it was not merged automatically"),
          h("ul", { class: "plain-list" }, issue.merge.reasons.map((reason) => h("li", {}, reason)))) : null,
        h("div", { class: "field" }, h("label", { for: "note-changes" }, "Requested changes"), feedback),
        checkOk ? null : h("p", { class: "note" }, "The check command does not pass on this patch."),
        ignore,
        buttons(approve, send,
          commandButton({ "data-cmd": "reject", class: "danger", onclick: () => act("reject", { text: read("changes") }, "Rejected") }, "Reject", "issue-reject"),
          nextToggle()));
    }
    case "attention": {
      const stage = { queued: "Triage", ready: "The build", built: "Review & merge", approved: "Landing" }[issue.failed_from] ?? "A run";
      return h("section", { class: "panel decision" }, h("h2", {}, `${stage} did not finish`),
        h("pre", { class: "out" }, issue.error),
        issue.patch ? h("div", { class: "field" }, h("label", { for: "note-changes" }, "Instructions for the builder"), note("changes", "What should the builder do differently?")) : null,
        buttons(h("button", { "data-cmd": "retry", class: "go", onclick: () => act("retry", {}, "Retrying") }, "Retry"),
          issue.patch ? h("button", { "data-cmd": "send-back", onclick: () => act("request_changes", { text: read("changes") }, "Sent back to build") }, "Send back to build") : null,
          commandButton({ "data-cmd": "reject", class: "danger", onclick: () => act("reject", {}, "Rejected") }, "Reject issue", "issue-reject"),
          issue.failed_from === "ready" ? h("button", { onclick: () => act("retry", { fresh: true }, "Retrying from a clean base") }, "Retry on clean base") : null));
    }
    case "done":
      return h("section", { class: "panel" },
        h("div", { class: "row between" },
          h("span", {}, chip("landed", "ok"), " Commit ", h("code", {}, String(issue.commit).slice(0, 12)), ` on ${issue.base_branch}, `,
            issue.merge?.auto ? "merged without review." : "after your approval."),
          h("button", { "data-cmd": "undo", class: "danger small", title: "Adds a revert commit; history is kept", onclick: () => act("undo", {}, "Reverting") }, "Undo")));
    case "reverted":
      return h("section", { class: "panel" }, chip("reverted"), " Landed as ", h("code", {}, String(issue.commit).slice(0, 12)), ", then reverted by ", h("code", {}, String(issue.reverted_by).slice(0, 12)), ".");
    case "split": {
      const children = issue.related.children;
      const folded = children.filter((child) => child.parent !== issue.id);
      return h("section", { class: "panel decision" },
        h("h2", {}, folded.length === children.length ? "Folded into other work" : "Split into separate issues"),
        h("p", {}, "Each issue has its own scope approval."),
        h("div", { class: "list" }, children.map(issueItem)));
    }
    case "rejected":
      return h("section", { class: "panel" }, h("div", { class: "row between" }, h("span", { class: "muted" }, "This issue was rejected."),
        h("button", { "data-cmd": "reopen", class: "small", onclick: () => act("reopen", {}, "Reopened") }, "Reopen")));
    default:
      return issue.cancellable
        ? h("div", { class: "grid cols-2" },
            h("section", { class: "panel" }, h("span", { class: "row" }, stateChip(issue.state), h("span", { class: "muted" }, "An agent is working on this."))),
            h("div", { class: "row end" },
              h("button", { "data-cmd": "cancel", class: "danger small", onclick: () => act("cancel", {}, "Cancel requested") }, "Cancel run")))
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
      stepErrors.delete(run.key);
      api(`/runs/${encodeURIComponent(run.key)}`).then((detail) => {
        stepErrors.delete(run.key);
        stepsOf.set(run.key, detail.steps);
        hooks.refresh(true);
      }).catch((error) => {
        stepErrors.set(run.key, error.message);
        hooks.refresh(true);
      });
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
        : stepErrors.has(run.key)
          ? h("p", { class: "field-error", role: "alert" }, `Steps did not load: ${stepErrors.get(run.key)}. Close and reopen the run to retry.`)
          : h("p", { class: "muted tight" }, run.key ? "Loading steps…" : "The run's journal is not on disk yet."),
      href ? h("p", { class: "tight" }, h("a", { href }, "Open the run")) : null));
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

// Previous / Next between the issues waiting for the human.
function pager(issue) {
  if (issue.state !== "plan_review" && issue.state !== "review") return null;
  const { prev, next } = neighbourNeedsYou(ui.status?.needs_you, issue.id);
  const button = (label, id) => id
    ? h("a", { class: "button small", href: `#/issues/${id}`, "aria-label": `${label} issue awaiting you` }, label)
    : h("span", { class: "button small", "aria-disabled": "true", "aria-label": `${label} issue awaiting you (none)` }, label);
  return h("div", { class: "pager" }, button("Previous", prev), button("Next", next));
}

export async function issueView(id) {
  const issue = await api(`/issues/${id}`);
  const patch = issue.has_patch ? await api(`/issues/${id}/patch`) : null;
  ui.status = await api("/status");
  paint([issue, patch?.length, ui.openRuns, [...stepsOf.keys()], [...stepErrors.entries()], ui.status.setup, ui.status.usage.state, ui.status.usage.probing, ui.status.paused], () => {
    const facts = issue.patch;
    const comment = () => attempt(() => api(`/issues/${issue.id}/action`, { action: "comment", text: view.querySelector("#note-comment").value })
      .then(() => { view.querySelector("#note-comment").value = ""; }), "Note added");
    return [
      h("div", { class: "head" },
        h("div", {},
          h("div", { class: "crumbs" }, h("a", { href: "#/issues" }, "Issues"), "/", h("span", { class: "mono" }, issue.id)),
          h("h1", {}, issue.title),
          issueMeta(issue),
          related(issue)),
        pager(issue)),
      banners(),
      decision(issue),
      h("div", { class: "grid cols-2" },
        h("div", { class: "stack" },
          facts ? h("section", { class: "panel" },
            h("div", { class: "row between heading" }, h("h2", {}, "Patch"),
              h("a", { class: "button small", href: `/api/issues/${issue.id}/patch`, download: `${issue.id}.patch` }, "Download .patch")),
            h("div", { class: "row" },
              chip(`${facts.files} file(s)`), chip(`+${facts.insertions}`, "ok"), chip(`−${facts.deletions}`, "bad"),
              chip(`check ${facts.check}`, facts.check === "passed" ? "ok" : "you"),
              issue.review ? chip(`agent: ${issue.review.recommendation}`, issue.review.recommendation === "merge" ? "ok" : "you") : chip("not reviewed yet"),
              h("span", { class: "mono muted" }, `on ${String(facts.base_sha).slice(0, 10)}`)),
            issue.review && issue.state !== "review" ? h("div", { class: "after" }, prose(issue.review.summary)) : null,
            patch !== null ? diffView(patch, { key: `${issue.id}:${facts.id}`, load: (path) => api(`/issues/${issue.id}/file?path=${encodeURIComponent(path)}`),
              rawUrl: (path, side) => `/api/issues/${issue.id}/raw?path=${encodeURIComponent(path)}&side=${side}`, highlights: issue.review?.highlights }) : null) : null,
          issue.plan && issue.state !== "plan_review" && issue.type !== "flows" ? h("section", { class: "panel" }, h("h2", {}, "Plan"), prose(issue.plan)) : null,
          h("section", { class: "panel" }, h("h2", {}, issue.type === "flows" ? "Instruction" : "Request"),
            issue.body ? prose(issue.body) : emptyState("No details given."))),
          h("section", { class: "panel" }, h("h2", {}, `History (${issue.runs.length} run${issue.runs.length === 1 ? "" : "s"})`),
          timeline(issue),
          h("div", { class: "feed-compose" },
            imageField({
              id: "note-comment",
              "data-keep": `${issue.id}-comment`,
              class: "short",
              placeholder: "Add a note for triage",
              hint: ["done", "rejected", "reverted", "split", "proposed"].includes(issue.state)
                ? undefined
                : "Moves the issue back to triage, which may send it on immediately to Approve scope or past it when risk is within the threshold. Drop or paste images (PNG, JPEG, GIF, WebP) to attach them.",
            }),
            h("div", { class: "after" }, h("button", { class: "small", onclick: comment }, "Add note"))))),
    ];
  });
}
