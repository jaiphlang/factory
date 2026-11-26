// Issues waiting for a human on a factory below this one. One row, one
// disclosure. The action is posted to that factory; the token never arrives
// in this page.

import { api, attempt } from "../lib/api.js";
import { clearFieldError, fieldError, h } from "../lib/dom.js";
import { stateChip } from "../lib/format.js";

const NEEDS_NOTE = new Set(["answer", "revise_plan", "request_changes", "comment"]);
const MAIN = {
  review: ["approve", "Approve", "Approved"],
  plan_review: ["approve_plan", "Approve plan", "Plan approved"],
  needs_info: ["answer", "Answer", "Answer sent"],
  attention: ["request_changes", "Request changes", "Changes requested"],
};
const EXTRA = {
  review: [["request_changes", "Request changes", "Changes requested"], ["comment", "Comment", "Note added"], ["reject", "Reject", "Rejected"]],
  plan_review: [["revise_plan", "Revise plan", "Sent back"], ["comment", "Comment", "Note added"], ["reject", "Reject", "Rejected"]],
  needs_info: [["comment", "Comment", "Note added"], ["reject", "Reject", "Rejected"]],
  attention: [["comment", "Comment", "Note added"], ["reject", "Reject", "Rejected"]],
};

function actionPath(path, id) {
  const head = String(path).split("/").map(encodeURIComponent).join("/children/");
  return `/children/${head}/issues/${encodeURIComponent(id)}/action`;
}

function unreachableRow(child) {
  const reason = String(child.error ?? "").replace(/\s+/g, " ").trim().slice(0, 150);
  return h("div", { class: "item child-need" },
    h("span", { class: "id" }, child.id || child.path),
    h("span", {},
      h("div", { class: "title" }, child.name || child.path),
      child.path && child.path !== child.id ? h("div", { class: "sub" }, child.path) : null),
    h("span", { class: "muted", title: reason || null }, "not reachable"));
}

function issueRow(issue) {
  const [action, label, done] = MAIN[issue.state] ?? ["comment", "Comment", "Note added"];
  const noteId = `need-note-${issue.path}-${issue.id}`.replace(/[^\w-]/g, "-");
  const box = h("textarea", { id: noteId, "data-keep": `need:${issue.path}:${issue.id}` });
  const send = (name, finished) => {
    const text = String(box.value ?? "").trim();
    if (NEEDS_NOTE.has(name) && !text) {
      fieldError(box, "Add a note");
      return;
    }
    clearFieldError(box);
    attempt(() => api(actionPath(issue.path, issue.id), text ? { action: name, text } : { action: name }), finished);
  };
  const button = (name, text, finished, submit) => h("button", {
    type: submit ? "submit" : "button",
    class: name === "reject" ? "small danger" : "small",
    onclick: (event) => {
      event.preventDefault?.();
      send(name, finished);
    },
  }, text);
  return h("details", { class: "item child-need" },
    h("summary", {},
      h("span", { class: "id" }, issue.id),
      h("span", {},
        h("div", { class: "title" }, issue.title),
        h("div", { class: "sub" }, [issue.path, issue.error].filter(Boolean).join(" · "))),
      h("span", { class: "need-side" }, stateChip(issue.state), h("span", { class: "need-verb" }, label))),
    h("form", { class: "need-form", onsubmit: (event) => { event.preventDefault?.(); send(action, done); } },
      h("div", { class: "field" },
        h("label", { for: noteId }, "Note"),
        box,
        h("p", { class: "muted hint" }, "Required to answer, revise, request changes or comment")),
      h("div", { class: "row" },
        button(action, label, done, true),
        ...(EXTRA[issue.state] ?? []).map(([name, text, finished]) => button(name, text, finished, false)))));
}

// Nothing to show when every factory below is reachable and none is waiting.
export function needsPanel(needs) {
  const children = Array.isArray(needs?.children) ? needs.children : [];
  const rows = children.flatMap((child) => (child.reachable === false ? [unreachableRow(child)] : (child.issues ?? []).map((issue) => issueRow({ ...issue, path: child.path }))));
  if (!rows.length) return null;
  const count = children.reduce((sum, child) => sum + (child.reachable === false ? 0 : (child.issues ?? []).length), 0);
  return h("section", { class: "panel" },
    h("h2", {}, count ? `Waiting on children (${count})` : "Waiting on children"),
    h("div", { class: "list" }, rows));
}
