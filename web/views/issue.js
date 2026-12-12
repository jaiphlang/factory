// One issue: the decision that is yours (if any), then everything that
// happened to it in one timeline: state changes, the conversation, and every
// run, each of which opens to show its steps.

import { Unauthorized, api, attempt } from "../lib/api.js";
import { imageField } from "../lib/attach.js";
import { emptyState, failureText, h, toast } from "../lib/dom.js";
import { ago, chip, diffView, live, neighbourNeedsYou, nextNeedsYou, phaseChip, prose, verdictText, safetyChip, shippedChip, stateChip, suggestedSafetyChip, reviewChip, checkChip } from "../lib/format.js";
import { hooks, issueIdsOf, paint, ui, view } from "../lib/state.js";
import { banners, showRefreshError } from "./chrome.js";
import { annotatedPlan, answerForm, commandButton, issueItem, keyAttrs, keyHint, priorityField, related, reviewBlock, scoreChips } from "./parts.js";
import { rejectIssue, stepErrors, stepsOf, timeline } from "./timeline.js";

const NEXT_KEY = "jaiph-next-after-approve";
// Checked "Ignore recommended rejection" boxes, by issue id, so a poll
// redraw does not lock Approve again.
const ignoredReject = new Set();
// An issue waiting for triage or an answer can be delegated to a child factory.
const DELEGABLE = ["queued", "needs_info"];

function wantsNext() {
  try { return localStorage.getItem(NEXT_KEY) === "1"; } catch { return false; }
}

function nextToggle() {
  return h("label", { class: "check" },
    h("input", { type: "checkbox", checked: wantsNext(), onchange: (event) => {
      // If storage is blocked, the box works for this page only.
      try { localStorage.setItem(NEXT_KEY, event.target.checked ? "1" : "0"); } catch { /* blocked */ }
    } }),
    "Open next issue that needs me");
}

// Where a submitted patch came from: its file and the commit it was written on.
function submittedChip(issue) {
  const { file = "", base_sha: base = "" } = issue.submitted ?? {};
  return chip(["Submitted patch", file, base ? `on ${base.slice(0, 10)}` : ""].filter(Boolean).join(" "));
}

// Meta chips under the title. Approval states drop the state chip (the
// card already says what to do) and label the rest.
function issueMeta(issue) {
  const approving = issue.state === "review" || issue.state === "plan_review";
  const agent = [issue.tier, issue.effort].filter(Boolean).join(" · ");
  const origin = issue.external?.url
    ? h("a", { href: issue.external.url, target: "_blank", rel: "noopener noreferrer" }, `${issue.external.type} #${issue.external.id}`)
    : issue.type === "patch" ? submittedChip(issue)
      : issue.source ? chip(approving ? `Created by: ${issue.source}` : issue.source) : null;
  const workflow = issue.type === "flows" ? chip("workflow edit", "agent") : issue.type === "sync" ? chip("merge conflict", "you") : null;
  if (approving) {
    return h("div", { class: "row meta" },
      safetyChip(issue.safety), suggestedSafetyChip(issue.suggested_safety), scoreChips(issue), priorityField(issue),
      issue.kind ? chip(`Type: ${issue.kind}`) : null,
      agent ? chip(`Agent: ${agent}`) : null,
      origin, workflow, h("span", { class: "muted" }, `opened ${ago(issue.created_at)}`));
  }
  return h("div", { class: "row meta" },
    // A question to answer is a Triage state: show the plain phase tag, not a second chip.
    issue.state === "needs_info" ? phaseChip("triage") : stateChip(issue.state), shippedChip(issue.shipped), workflow,
    issue.kind ? chip(issue.kind) : null,
    safetyChip(issue.safety), suggestedSafetyChip(issue.suggested_safety), scoreChips(issue), priorityField(issue),
    agent ? chip(agent) : null,
    origin, h("span", { class: "muted" }, `opened ${ago(issue.created_at)}`));
}

function decision(issue) {
  const act = (action, extra = {}, done) => attempt(() => api(`/issues/${issue.id}/action`, { action, ...extra }), done);
  const note = (key, placeholder, edge) => imageField({ "data-keep": `${issue.id}-${key}`, id: `note-${key}`, placeholder, class: edge });
  const read = (key) => view.querySelector(`#note-${key}`)?.value ?? "";
  const card = (title, lead, ...body) => h("section", { class: "panel decision triage" }, h("h2", {}, title), lead instanceof Node ? lead : h("p", {}, lead), body);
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
    case "needs_info": {
      const form = answerForm(issue, () => sync());
      // Like the plan, the question takes comments; its own draft key keeps them apart.
      const question = annotatedPlan(`${issue.id}-question`, () => sync());
      const submit = async (text, done) => {
        if (text !== null && await act("answer", { text }, done)) {
          question.forget();
          form?.forget();
        }
      };
      // With nothing typed or commented, the main button confirms the agent's guesses.
      const approve = commandButton({ "data-cmd": "approve", "data-primary": "", ...keyAttrs("primary", "Approve"), class: "btn-approve",
        onclick: () => submit("Approved: your guesses are right", "Approved") }, "Approve", "issue-approve");
      const answer = note("answer", form ? undefined : "Your answer", "edge-triage");
      const sendButton = commandButton({ "data-cmd": "answer", "data-primary": "", class: "btn-triage",
        onclick: () => { const typed = question.toText(read("answer")); return submit(form ? form.answer(typed) : typed, "Answer sent"); } }, "Send answer", "primary");
      const sync = swapOnFeedback(answer, "answer", approve, sendButton, () => question.annotations().length > 0 || !!form?.filled());
      // The question is agent text, so it may carry Markdown and a diagram.
      return card(issue.delegated ? "The child factory did not finish" : "The agent has a question", question.render(issue.question),
        form?.node,
        form ? h("div", { class: "field" }, h("label", { for: "note-answer" }, "Comment or your own answer ", h("span", { class: "muted" }, "(optional)")), answer) : answer,
        buttons(approve, sendButton,
          commandButton({ "data-cmd": "reject", class: "danger", onclick: () => rejectIssue(issue) }, "Reject issue", "issue-reject")));
    }
    case "plan_review": {
      // The plan reads as rendered markdown. Select a phrase and type to
      // comment on it, or press Delete or Backspace to strike it out; the
      // note floats to the right of the text. Edit plan swaps in the textarea. The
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
        // Esc leaves the editor, keeping the edits (it is not a discard).
        if (editor.hidden) toggle.removeAttribute("data-cancel");
        else toggle.setAttribute("data-cancel", "");
        if (editor.hidden) {
          showPlan();
          sync();
        }
      } }, "Edit plan");
      editor.hidden = true;
      const feedback = note("revise", "What should the plan do differently?", "edge-plan");
      const approve = commandButton({ "data-cmd": "approve", "data-primary": "", ...keyAttrs("primary", "Approve plan"), class: "btn-approve", onclick: async () => {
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
      const send = commandButton({ "data-cmd": "send-back", "data-primary": "", class: "btn-plan", onclick: async () => {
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
            if (await rejectIssue(issue, { text: plan.toText(read("revise")) })) plan.forget();
          } }, "Reject issue", "issue-reject"),
          nextToggle()));
    }
    case "review": {
      if (issue.delegated?.state === "done") {
        return kindCard("merge", null, "Accept the child's result?", `Done on ${issue.delegated.child} as ${issue.delegated.issue}. Check it there; nothing is merged here.`,
          issue.summary ? prose(issue.summary) : null,
          buttons(commandButton({ "data-cmd": "approve", "data-primary": "", ...keyAttrs("primary", "Approve"), class: "btn-approve", onclick: andNext("approve", () => ({}), "Approved") }, "Approve", "issue-approve"),
            commandButton({ "data-cmd": "reject", class: "danger", onclick: () => rejectIssue(issue) }, "Reject", "issue-reject")),
          h("div", { class: "after" }, nextToggle()));
      }
      const flows = issue.type === "flows";
      const review = issue.review ?? {};
      const rec = review.status;
      // The builder's tests; Integrate runs the full tests before landing.
      const checkOk = issue.patch?.check !== "failed" || flows;
      const feedback = note("changes", undefined, "edge-review");
      const approve = commandButton({ "data-cmd": "approve", "data-primary": "", ...keyAttrs("primary", "Approve and merge"), class: "btn-approve", onclick: andNext("approve", () => ({}), "Approved") }, "Approve and merge", "issue-approve");
      const send = commandButton({ "data-cmd": "send-back", "data-primary": "", class: "btn-review", onclick: () => act("request_changes", { text: read("changes") }, "Sent back to build") }, "Request changes", "primary");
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
      const recommended = rec ? h("div", { class: "rec-line" }, h("span", { class: "rec-label" }, "Recommended:"), verdictText(rec, rec === "approve" ? "approve and merge" : rec)) : null;
      const why = issue.merge?.reasons?.length ? h("div", { class: "why" },
        h("h3", {}, "Why it was not merged automatically"),
        h("ul", { class: "plain-list" }, issue.merge.reasons.map((reason) => h("li", {}, reason)))) : null;
      return kindCard("merge", null, "Merge this patch?", "",
        rec ? h("header", { class: "rec" },
          reviewBlock(issue, { recommended, why }),
          review.conflicts === "resolved" ? h("p", { class: "after" }, chip("conflicts were resolved by an agent", "you")) : null) : why,
        h("div", { class: "field requested" }, h("label", { for: "note-changes" }, "Requested changes"), feedback),
        checkOk ? null : h("p", { class: "note" }, "The tests that cover this patch fail."),
        ignore,
        buttons(approve, send,
          commandButton({ "data-cmd": "reject", class: "danger", onclick: () => rejectIssue(issue, { text: read("changes") }) }, "Reject", "issue-reject"),
          nextToggle()));
    }
    case "attention": {
      const stage = { queued: "Triage", ready: "The build", built: "The agent review", reviewed: "The agent review", approved: "Integrate" }[issue.failed_from] ?? "A run";
      // A submitted patch refused before triage never goes to an agent; one
      // Integrate could not replay or pass can go to build, note optional.
      // One whose dependency closed failed nothing: Retry merges it anyway.
      const submitted = issue.type === "patch";
      const buildable = issue.patch && !(submitted && (issue.failed_from === "queued" || issue.after_closed));
      const toBuild = submitted && ["approved", "built", "reviewed"].includes(issue.failed_from);
      const heading = issue.after_closed ? `${issue.after_closed} closed` : `${stage} did not finish`;
      return h("section", { class: "panel decision attention" }, h("h2", {}, "Needs attention"), h("p", {}, heading),
        ...failureText(issue.error),
        buildable ? h("div", { class: "field" }, h("label", { for: "note-changes" }, "Instructions for the builder"), note("changes", "What should the builder do differently?")) : null,
        buttons(h("button", { "data-cmd": "retry", class: "btn-dark", onclick: () => act("retry", {}, "Retrying") }, "Retry"),
          toBuild && buildable ? h("button", { "data-cmd": "send-back", onclick: () => act("send_to_build", { text: read("changes") }, "Sent to build") }, "Send to build")
            : buildable ? h("button", { "data-cmd": "send-back", onclick: () => act("request_changes", { text: read("changes") }, "Sent back to build") }, "Send back to build") : null,
          commandButton({ "data-cmd": "reject", class: "danger", onclick: () => rejectIssue(issue) }, "Reject issue", "issue-reject"),
          issue.failed_from === "ready" ? h("button", { onclick: () => act("retry", { fresh: true }, "Retrying from a clean base") }, "Retry on clean base") : null));
    }
    case "delegated": {
      // field-error is the icon, the text and the border. The poll retries; the message stays until it succeeds.
      const error = issue.delegated?.error;
      return h("section", { class: "panel" },
        error
          ? h("p", { class: "field-error", role: "status" }, `${error}. The next check tries again.`)
          : h("p", { class: "muted" }, "A child factory works on this."),
        h("div", { class: "row end" },
          commandButton({ "data-cmd": "reject", class: "danger small", onclick: () => rejectIssue(issue) }, "Reject issue", "issue-reject")));
    }
    case "done":
      if (!issue.commit && issue.delegated) {
        return h("section", { class: "panel" }, chip("done", "ok"), ` On ${issue.delegated.child} as ${issue.delegated.issue}, after your approval.`);
      }
      return h("section", { class: "panel" },
        h("div", { class: "row between" },
          h("span", {}, chip("Done", "ok"), " Commit ", h("code", {}, String(issue.commit).slice(0, 12)), ` on ${issue.base_branch}, `,
            issue.merge?.auto ? "landed without review." : "after your approval."),
          h("button", { "data-cmd": "undo", class: "danger small", title: "Not shipped yet: drops it from the factory's clone. Shipped: files an Undo issue that takes it out.", onclick: () => act("undo", {}, "Undoing") }, "Undo")));
    case "reverted":
      return h("section", { class: "panel" }, chip("reverted"), " Landed as ", h("code", {}, String(issue.commit).slice(0, 12)),
        issue.reverted_by ? [", then undone by ", h("code", {}, String(issue.reverted_by).slice(0, 12)), "."] : ", then dropped from the factory's clone before it shipped.");
    case "split": {
      const children = issue.related.children;
      const folded = children.filter((child) => child.parent !== issue.id);
      return h("section", { class: "panel decision" },
        h("h2", {}, folded.length === children.length ? "Folded into other work" : "Split into separate issues"),
        h("p", {}, "Each issue has its own scope approval."),
        issue.hold ? h("p", { class: "muted" }, issue.hold) : null,
        h("div", { class: "list" }, children.map(issueItem)));
    }
    case "rejected":
      return h("section", { class: "panel" }, h("div", { class: "row between" }, h("span", { class: "muted" }, "This issue was rejected."),
        h("button", { "data-cmd": "reopen", class: "small", onclick: () => act("reopen", {}, "Reopened") }, "Reopen")));
    default: {
      const at = issue.runs?.findLast((run) => run.status === "running")?.started_at;
      return issue.cancellable
        ? h("section", { class: "panel" },
            h("div", { class: "row between" },
              h("span", { class: "row" }, stateChip(issue.state), h("span", { class: "muted" }, "An agent is working on this.", at ? [" started ", live(at, "ago")] : null)),
              h("button", { "data-cmd": "cancel", class: "danger small", onclick: () => act("cancel", {}, "Cancel requested") }, "Cancel run")))
        : null;
    }
  }
}

// Hands a waiting issue to a child factory. Shown only when one is set up.
function delegateTo(issue) {
  const children = ui.status?.children ?? [];
  if (!DELEGABLE.includes(issue.state) || issue.type === "flows" || children.length === 0) return null;
  if ((issue.external && !issue.external.trusted) || issue.untrusted) {
    return h("span", { class: "muted", title: "Text from an untrusted author is built here, where a human reviews the patch" }, "Cannot delegate: untrusted input");
  }
  // The builder asked after building on a guess: the patch would be dropped.
  if (issue.state === "needs_info" && issue.patch && !issue.delegated) return h("span", { class: "muted", title: "Answer to have it built again here, or reject it" }, "Cannot delegate: holds a patch");
  return h("select", { "aria-label": "Delegate to a child factory", onchange: (event) => {
    const child = event.target.value;
    event.target.value = "";
    if (child) attempt(() => api(`/issues/${issue.id}/delegate`, { child }), `Delegated to ${child}`);
  } }, h("option", { value: "" }, "Delegate to…"), children.map((entry) => h("option", { value: entry.id }, entry.id)));
}

// Previous / Next between the issues waiting for the human.
function pager(issue) {
  if (issue.state !== "plan_review" && issue.state !== "review") return null;
  const { prev, next } = neighbourNeedsYou(ui.status?.needs_you, issue.id);
  const button = (label, id, command) => id
    ? h("a", { class: "button small", href: `#/issue/${id}`, "aria-label": `${label} issue awaiting you`, ...keyAttrs(command, `${label} issue`) }, label, keyHint(command))
    : h("span", { class: "button small", "aria-disabled": "true", "aria-label": `${label} issue awaiting you (none)` }, label);
  return h("div", { class: "pager" }, button("Previous", prev, "prev-issue"), button("Next", next, "next-issue"));
}

const MB = (bytes) => (bytes >= 100_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1000))} KB`);

// A patch over the size the page shows by default: say why, name the
// largest files, and offer it anyway.
function largePatch(issue, large) {
  return h("div", { class: "field-error gap-top", role: "alert" },
    `This patch is ${MB(large.bytes)}, more than the ${MB(large.limit)} the page shows by default, so it is not shown and it never lands without you. Largest: `,
    large.largest.map((file, index) => [index ? ", " : "", h("span", { class: "mono" }, file.path), ` (${MB(file.bytes)})`]),
    ". ",
    h("button", { class: "small", onclick: () => { ui.showLargePatch = `${issue.id}:${issue.patch.id}`; hooks.redraw(); } }, "Show anyway"));
}

// No note on a landed or closed issue: it would not reopen it.
const CLOSED = ["done", "rejected", "reverted", "split"];

export async function issueView(id) {
  const issue = await api(`/issues/${id}`).catch((error) => (error.status === 404 ? null : Promise.reject(error)));
  if (!issue) {
    ui.status = await api("/status");
    return paint(["missing", id], () => [
      h("div", { class: "head" }, h("div", {}, h("h1", {}, "Issue not found"))),
      h("section", { class: "panel" }, emptyState(`No issue ${id}.`, h("a", { class: "button primary", href: "#/issues" }, "Go back to Issues"))),
    ]);
  }
  // A patch too large to show is loaded only after "Show anyway".
  const large = issue.patch?.oversize ?? null;
  // A workflow edit the factory filed itself, whose text is its plan.
  const instruction = issue.type === "flows" && (!issue.plan || issue.plan === issue.body);
  const shown = ui.showLargePatch === `${issue.id}:${issue.patch?.id}`;
  const patch = issue.has_patch && (!large || shown) ? await api(`/issues/${id}/patch`) : null;
  ui.status = await api("/status");
  // Prev/next ids refresh in the background; a failed refresh keeps the old ids.
  api("/issues").then((list) => { ui.issueIds = issueIdsOf(list.issues); }).catch((error) => (error instanceof Unauthorized ? hooks.login() : showRefreshError(error)));
  paint([issue, patch?.length, shown, ui.openRuns, [...stepsOf.keys()], [...stepErrors.entries()], ui.status.setup, ui.status.usage.state, ui.status.usage.probing, ui.status.paused, ui.status.children], () => {
    const facts = issue.patch;
    const copy = issue.state === "review" ? null : reviewBlock(issue);
    const comment = () => attempt(() => api(`/issues/${issue.id}/action`, { action: "comment", text: view.querySelector("#note-comment").value })
      .then(() => { view.querySelector("#note-comment").value = ""; }), "Note added");
    return [
      banners(),
      h("div", { class: "head" },
        h("div", {},
          h("div", { class: "crumbs" }, h("a", { href: "#/issues" }, "Issues"), "/", h("span", { class: "mono" }, issue.id)),
          h("h1", {}, issue.title),
          issueMeta(issue),
          related(issue), issue.waiting ? h("p", { class: "muted tight" }, issue.waiting) : null),
        delegateTo(issue) ?? pager(issue)),
      h("div", { class: "grid cols-2" },
        h("div", { class: "stack" },
          decision(issue),
          facts ? h("section", { class: "panel" },
            h("div", { class: "row" },
              chip(`${facts.files} file(s)`), chip(`+${facts.insertions}`, "run-status ok"), chip(`−${facts.deletions}`, "bad"),
              checkChip(issue, facts.check),
              reviewChip(issue.review),
              h("span", { class: "mono muted" }, `on ${String(facts.base_sha).slice(0, 10)}`),
              h("a", { class: "button small push-right", href: `/api/issues/${issue.id}/patch`, download: `${issue.id}.patch` }, "Download .patch")),
            copy ? h("div", { class: "after" }, copy) : null,
            large && !shown ? largePatch(issue, large) : null,
            patch !== null ? diffView(patch, { key: `${issue.id}:${facts.id}`, load: (path) => api(`/issues/${issue.id}/file?path=${encodeURIComponent(path)}`),
              rawUrl: (path, side) => `/api/issues/${issue.id}/raw?path=${encodeURIComponent(path)}&side=${side}`, highlights: issue.review?.highlights, keyChanges: issue.key_changes }) : null) : null,
          issue.plan && issue.state !== "plan_review" && !instruction ? h("section", { class: "panel" }, h("h2", {}, "Plan"), prose(issue.plan)) : null,
          h("section", { class: "panel" }, h("h2", {}, instruction ? "Instruction" : "Request"),
            issue.body ? prose(issue.body) : emptyState("No details given."))),
          h("section", { class: "panel history" }, h("h2", {}, `History (${issue.runs.length} run${issue.runs.length === 1 ? "" : "s"})`),
          timeline(issue),
          CLOSED.includes(issue.state) ? null : h("div", { class: "feed-compose" },
            imageField({
              id: "note-comment",
              "data-keep": `${issue.id}-comment`,
              class: "short",
              placeholder: issue.state === "delegated" ? "Add a note" : "Add a note for triage",
              hint: issue.state === "delegated"
                ? "Stays delegated; the child keeps the work"
                : "Moves the issue back to triage, which may send it on immediately to plan approval or past it when safety meets the minimum. Drop or paste images (PNG, JPEG, GIF, WebP) to attach them.",
            }),
            h("div", { class: "after" }, h("button", { class: "small", onclick: comment }, "Add note"))))),
    ];
  });
}
