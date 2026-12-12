// Skills: instructions you give the agents beyond the workflows, and the
// steps that get them.

import { api, attempt, commitChange } from "../lib/api.js";
import { emptyState, h, notice } from "../lib/dom.js";
import { hooks, paint, ui } from "../lib/state.js";
import { banners } from "./chrome.js";
import { commandButton } from "./parts.js";

function stepBoxes(steps, chosen, onchange, disabled) {
  return h("span", { class: "steps" }, steps.map((step) =>
    h("label", { class: "step-box", title: step.detail },
      h("input", { type: "checkbox", checked: chosen.includes(step.id), disabled, onchange: (event) => {
        onchange(event.target.checked ? [...chosen, step.id] : chosen.filter((id) => id !== step.id));
      } }),
      step.label)));
}

function stepChoices(steps, preset = []) {
  return h("div", { class: "steps" }, steps.map((step) =>
    h("label", { class: "step-box", title: step.detail }, h("input", { type: "checkbox", name: "step", value: step.id, checked: preset.includes(step.id) }), step.label)));
}

const checkedSteps = (form) => [...form.querySelectorAll("input[name=step]:checked")].map((node) => node.value);

export async function skillsView() {
  const [status, data] = await Promise.all([api("/status"), api("/skills")]);
  ui.status = status;
  const state = ui.skills;
  const busyNow = (value) => { state.saving = value; };
  // The page polls status, so the buttons come back as soon as the factory
  // has finished writing. Only a write blocks a save; landing a change
  // (Integrate) does not.
  const writing = Boolean(status.clone.writing);
  paint([data, state.form, state.saving, state.draft, writing, status.paused], () => {
    const busy = state.saving || writing;
    const open = (form) => () => { state.form = state.form === form ? "" : form; state.draft = null; hooks.redraw(); };
    const close = (ok) => { if (ok) { state.form = ""; state.draft = null; hooks.refresh(true); } };

    const newForm = state.form === "new" ? h("form", { class: "panel", onsubmit: (event) => {
      event.preventDefault();
      const form = event.target;
      commitChange("/skills", { name: form.name.value.trim(), description: form.description.value, body: form.body.value, stages: checkedSteps(form) }, "Skill added", busyNow).then(close);
    } },
      h("h2", {}, "New skill"),
      h("div", { class: "field" }, h("label", { for: "skill-name" }, "Name"),
        h("input", { type: "text", id: "skill-name", name: "name", required: true, pattern: "[a-z0-9][a-z0-9_-]*", "data-keep": "skill-name", placeholder: "release-notes" })),
      h("div", { class: "field" }, h("label", { for: "skill-description" }, "When should an agent use it? One line; this is what the agent sees first."),
        h("input", { type: "text", id: "skill-description", name: "description", required: true, "data-keep": "skill-description", placeholder: "Use when a change is user-visible and needs a changelog entry." })),
      h("div", { class: "field" }, h("label", { for: "skill-body" }, "Instructions (Markdown)"),
        h("textarea", { id: "skill-body", name: "body", required: true, class: "tall", "data-keep": "skill-body", placeholder: "# Release notes\n\n1. Add one line under \"Unreleased\" in CHANGELOG.md …" })),
      h("div", { class: "field" }, h("label", {}, "Steps that get this skill"), stepChoices(data.steps, ["build"])),
      h("div", { class: "row actions" }, h("button", { class: "primary", type: "submit", disabled: busy }, "Add skill"), commandButton({ type: "button", "data-cancel": "", onclick: open("new") }, "Cancel", "cancel"))) : null;

    const importForm = state.form === "import" ? h("section", { class: "panel" },
      h("h2", {}, "Import a skill from GitHub"),
      h("p", { class: "muted" }, "Nothing is added until you have read the skill and confirmed."),
      h("form", { class: "row", onsubmit: (event) => {
        event.preventDefault();
        const form = event.target;
        attempt(async () => {
          state.draft = await api("/skills/fetch", { source: form.source.value.trim(), path: form.path.value.trim(), ref: form.ref.value.trim() });
        });
      } },
        h("input", { type: "text", name: "source", required: true, "data-keep": "import-source", placeholder: "owner/repo", "aria-label": "Repository", class: "grow" }),
        h("input", { type: "text", name: "path", "data-keep": "import-path", placeholder: "skills/my-skill", "aria-label": "Folder in the repository", class: "grow" }),
        h("input", { type: "text", name: "ref", "data-keep": "import-ref", placeholder: "branch or tag (optional)", "aria-label": "Branch or tag", class: "grow" }),
        h("button", { type: "submit" }, "Fetch for review"), commandButton({ type: "button", "data-cancel": "", onclick: open("import") }, "Cancel", "cancel")),
      state.draft ? h("form", { class: "after", onsubmit: (event) => {
        event.preventDefault();
        const form = event.target;
        commitChange("/skills/install", { name: form.name.value.trim(), files: state.draft.files, source: state.draft.source, stages: checkedSteps(form) }, "Skill added", busyNow).then(close);
      } },
        h("p", {}, h("strong", {}, state.draft.source), ` · ${state.draft.files.length} file(s)`, state.draft.description ? ` · ${state.draft.description}` : ""),
        state.draft.files.map((file) => h("details", { class: "diff-file", open: file.path === "SKILL.md" }, h("summary", {}, file.path), h("pre", { class: "out flush" }, file.content))),
        h("div", { class: "field" }, h("label", { for: "import-name" }, "Name in this repository"),
          h("input", { type: "text", id: "import-name", name: "name", required: true, pattern: "[a-z0-9][a-z0-9_-]*", value: state.draft.name })),
        h("div", { class: "field" }, h("label", {}, "Steps that get this skill"), stepChoices(data.steps, [])),
        h("div", { class: "row actions" }, h("button", { class: "primary", type: "submit", disabled: busy }, "I have read it: add this skill"))) : null) : null;

    return [
      banners(),
      h("div", { class: "head" },
        h("div", {},
          h("p", {}, "Instructions for the agents, assigned to the steps that may use them.")),
        h("span", { class: "row" }, h("button", { onclick: open("import") }, "Import from GitHub"), h("button", { class: state.form ? "" : "primary", onclick: open("new") }, "New skill"))),
      state.saving ? notice("info", "Validating and committing…")
        : writing ? notice("info", "The factory is saving another change. Adding, changing and removing skills comes back on its own in a moment.") : null,
      newForm,
      importForm,
      h("section", { class: "panel" },
        data.skills.length ? h("div", { class: "table-wrap" }, h("table", {},
          h("thead", {}, h("tr", {}, ["Skill", "Steps that get it", ""].map((label) => h("th", {}, label)))),
          h("tbody", {}, data.skills.map((skill) => h("tr", {},
            h("td", {}, h("a", { href: `#/flows/${skill.path}` }, h("strong", {}, skill.name)), h("span", { class: "muted" }, ` · ${skill.files} file(s)`),
              h("div", { class: "muted measure" }, skill.description || "No description: agents will not know when to use it.")),
            h("td", {}, stepBoxes(data.steps, skill.stages, (stages) => commitChange(`/skills/${skill.name}/stages`, { stages }, "Steps updated", busyNow), busy)),
            h("td", {}, h("button", { class: "small danger", disabled: busy, onclick: () => {
              if (confirm(`Remove the ${skill.name} skill and its files?`)) commitChange(`/skills/${skill.name}/remove`, {}, "Skill removed", busyNow);
            } }, "Remove")))))))
          : emptyState("No skills yet.", h("button", { onclick: open("new") }, "New skill"))),
      h("details", { class: "more" }, h("summary", {}, "About skills"),
        h("p", { class: "muted measure" }, "A skill is a folder in .jaiph/factory/skills with a SKILL.md and any supporting files. Agents are told which skills their step has and read one when it applies. Click a skill to edit it. Agents working on issues cannot change this page.")),
    ];
  });
}
