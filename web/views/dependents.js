// What happens to issues that wait on this one when it is rejected.
// Reject on the issue page calls rejectIssue: with none waiting, that is a
// reject as before; with any, a dialog asks for each.

import { api, attempt } from "../lib/api.js";
import { h } from "../lib/dom.js";
import { STATE } from "../lib/format.js";

const TRIAGE = "triage";
const REJECT = "reject";
const LABEL = { [TRIAGE]: "Send back to triage", [REJECT]: "Reject too" };

let overlay = null;
let returnTo = null;

function close() {
  overlay?.remove();
  overlay = null;
  returnTo?.focus?.();
  returnTo = null;
}

function stateName(state) {
  return STATE[state]?.[0] ?? state;
}

function heading(n) {
  return n === 1 ? "1 issue depends on this one" : `${n} issues depend on this one`;
}

function consensus(choices) {
  const values = Object.values(choices);
  if (values.every((value) => value === TRIAGE)) return TRIAGE;
  if (values.every((value) => value === REJECT)) return REJECT;
  return null;
}

function radio(id, choice, selected, onPick) {
  const node = h("input", {
    type: "radio",
    name: `dep-${id}`,
    value: choice,
    "data-issue": id,
    "data-choice": choice,
    "aria-label": LABEL[choice],
    onclick: () => onPick(id, choice),
  });
  node.checked = selected;
  return node;
}

export function rejectIssue(issue, extra = {}, done = "Rejected") {
  const list = issue.dependents ?? [];
  if (!list.length) return attempt(() => api(`/issues/${issue.id}/action`, { action: "reject", ...extra }), done);
  const choices = Object.fromEntries(list.map((dep) => [dep.id, TRIAGE]));
  return new Promise((resolve) => {
    close();
    returnTo = document.activeElement;
    const nodes = new Map();
    const radios = [];
    let allRow = null;
    const pick = (id, choice) => {
      if (id === "all") for (const dep of list) choices[dep.id] = choice;
      else choices[id] = choice;
      sync();
    };
    const cell = (id, choice, selected, row, col) => {
      const node = radio(id, choice, selected, pick);
      nodes.set(`${id}:${choice}`, node);
      radios.push({ node, id, choice, row, col });
      return h("td", {}, node);
    };
    const issueCell = (dep) => {
      const state = stateName(dep.state);
      const text = `${dep.id} ${dep.title} · ${state}`;
      return h("td", { class: "issue-cell", title: text }, h("span", { class: "mono" }, dep.id), " ", dep.title, " · ", state);
    };
    const rows = list.map((dep, row) => h("tr", {}, issueCell(dep), cell(dep.id, TRIAGE, true, row, 0), cell(dep.id, REJECT, false, row, 1)));
    if (list.length >= 2) {
      allRow = h("tr", { "data-all": "" }, h("td", {}, "All"), cell("all", TRIAGE, true, list.length, 0), cell("all", REJECT, false, list.length, 1));
      rows.push(allRow);
    }
    const sync = () => {
      for (const dep of list) {
        nodes.get(`${dep.id}:${TRIAGE}`).checked = choices[dep.id] === TRIAGE;
        nodes.get(`${dep.id}:${REJECT}`).checked = choices[dep.id] === REJECT;
      }
      if (!allRow) return;
      const all = consensus(choices);
      nodes.get(`all:${TRIAGE}`).checked = all === TRIAGE;
      nodes.get(`all:${REJECT}`).checked = all === REJECT;
      if (all === null) allRow.setAttribute("data-mixed", "");
      else allRow.removeAttribute("data-mixed");
    };
    const finish = (ok) => {
      const map = { ...choices };
      close();
      if (!ok) return resolve(false);
      resolve(attempt(() => api(`/issues/${issue.id}/action`, { action: "reject", ...extra, dependents: map }), done));
    };
    const cancel = h("button", { type: "button", "data-cancel": "", onclick: () => finish(false) }, "Cancel");
    const onKey = (event) => {
      const key = event.key;
      if (key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        return finish(false);
      }
      if (key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        return finish(event.target === cancel ? false : true);
      }
      const here = radios.find((entry) => entry.node === event.target) ?? radios[0];
      if (!here) return;
      if (key === " ") {
        event.preventDefault();
        event.stopPropagation();
        return pick(here.id, here.choice);
      }
      const last = Math.ceil(radios.length / 2) - 1;
      let { row, col } = here;
      if (key === "ArrowRight") col = 1;
      else if (key === "ArrowLeft") col = 0;
      else if (key === "ArrowDown") row = Math.min(last, row + 1);
      else if (key === "ArrowUp") row = Math.max(0, row - 1);
      else return;
      event.preventDefault();
      event.stopPropagation();
      radios.find((entry) => entry.row === row && entry.col === col)?.node.focus();
    };
    const title = heading(list.length);
    overlay = h("div", { class: "overlay", onmousedown: (event) => event.target === overlay && finish(false) },
      h("div", {
        class: "dialog dependents",
        role: "dialog",
        "aria-modal": "true",
        "aria-labelledby": "dependents-title",
        tabindex: "-1",
        onkeydown: onKey,
      },
        h("h2", { id: "dependents-title" }, title),
        h("p", {}, "Choose what happens to each when you reject it."),
        h("table", {},
          h("thead", {}, h("tr", {}, h("th", {}, "Issue"), h("th", {}, LABEL[TRIAGE]), h("th", {}, LABEL[REJECT]))),
          h("tbody", {}, rows)),
        h("div", { class: "row actions" },
          h("button", { type: "button", class: "danger", onclick: () => finish(true) }, "Reject"),
          cancel)));
    document.body.append(overlay);
    radios[0]?.node.focus();
  });
}
