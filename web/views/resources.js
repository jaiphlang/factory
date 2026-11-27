// Resources: what agents draw on besides this repository. Related
// repositories are edited here (saved to factory.json through the settings
// path); skills are listed read-only and managed on their own page.

import { api, attempt } from "../lib/api.js";
import { emptyState, h } from "../lib/dom.js";
import { ago, chip } from "../lib/format.js";
import { hooks, paint, ui } from "../lib/state.js";
import { banners } from "./chrome.js";
import { saveSetting } from "./parts.js";

// A git URL ("scheme://…" or scp-style "user@host:path"); anything else is a directory.
const isUrl = (source) => /^[\w+.-]+:\/\//.test(source) || /^[\w.-]+@[\w.-]+:/.test(source);

// A sibling child factory, declared as child:<id>. Never inferred.
const CHILD = /^child:([a-z0-9][a-z0-9_-]{0,40})$/;

// What the form sends: name, a path or a url, and a branch. Never credentials.
// A sibling child is child:<id> and nothing else.
function entryFrom(form) {
  const source = form.source.value.trim();
  const name = form.name.value.trim();
  const child = CHILD.exec(source);
  if (child) return { name, child: child[1] };
  return { name, [isUrl(source) ? "url" : "path"]: source, branch: form.branch.value.trim() };
}

function sourceOf(entry) {
  if (entry?.child) return `child:${entry.child}`;
  return entry ? (entry.path ?? entry.url ?? "") : "";
}

export async function resourcesView() {
  const [status, skills] = await Promise.all([api("/status"), api("/skills")]);
  ui.status = status;
  paint([status.context, status.isolation, skills, ui.resources.form], () => [
    h("div", { class: "head" }, h("div", {}, h("h1", {}, "Resources"),
      h("p", {}, "What agents read besides this repository."))),
    banners(),
    relatedPanel(status),
    skillsPanel(skills),
  ]);
}

function setForm(form) {
  ui.resources.form = form;
  hooks.refresh(true);
}

// Add (form "new") or edit (form = the entry's name) one repository.
function repoForm(entry) {
  const key = entry ? `repo-${entry.name}` : "repo-new";
  const submit = async (event) => {
    event.preventDefault();
    const form = event.target;
    const value = entryFrom(form);
    const patch = entry ? { edit_context: { name: entry.name, entry: value } } : { add_context: value };
    if (await saveSetting(patch, form.name)) setForm("");
  };
  const field = (label, input, hint) => h("div", { class: "field" }, h("label", { for: input.id }, label), input, hint ? h("p", { class: "muted hint" }, hint) : null);
  return h("form", { class: "after", onsubmit: submit },
    field("Name", h("input", { type: "text", id: `${key}-name`, name: "name", required: true, pattern: "[a-z0-9][a-z0-9_\\-]{0,40}", class: "mono", "data-keep": `${key}-name`, value: entry?.name ?? "", placeholder: "sdk" }),
      "Lowercase letters, digits, - or _"),
    field("Directory, URL, or sibling", h("input", { type: "text", id: `${key}-source`, name: "source", required: true, class: "mono", spellcheck: "false", "data-keep": `${key}-source`, value: sourceOf(entry), placeholder: "~/work/sdk" }),
      "Sibling on this machine: child:web"),
    field("Branch", h("input", { type: "text", id: `${key}-branch`, name: "branch", class: "mono", "data-keep": `${key}-branch`, value: entry?.branch_saved ?? "", placeholder: "default branch" })),
    h("div", { class: "row actions" },
      h("button", { type: "submit" }, entry ? "Save" : "Add repository"),
      h("button", { type: "button", "data-cancel": "", onclick: () => setForm("") }, "Cancel"),
      entry ? h("button", { type: "button", class: "danger", onclick: (event) => {
        if (confirm(`Remove ${entry.name} from the related repositories?`)) saveSetting({ remove_context: entry.name }, event.target).then((ok) => ok && setForm(""));
      } }, "Remove") : null));
}

// Other repositories agents may read but never change.
function relatedPanel(status) {
  const repos = status.context;
  const open = ui.resources.form;
  const syncing = repos.some((entry) => entry.syncing);
  return h("section", { class: "panel" },
    h("div", { class: "row between heading" }, h("h2", {}, "Related repositories"),
      h("span", { class: "row" },
        repos.length ? h("button", { class: "small", disabled: syncing, onclick: () => attempt(() => api("/context/sync", {}), "Refreshing") },
          syncing ? "Refreshing…" : "Refresh now") : null,
        open === "new" ? null : h("button", { class: "small", onclick: () => setForm("new") }, "Add"))),
    repos.length
      ? h("dl", { class: "facts" }, repos.map((entry) => [
          h("dt", {}, entry.name),
          h("dd", {},
            entry.error ? chip("failed", "bad") : entry.note ? chip("not mounted", "") : entry.commit ? chip(`${entry.branch} ${entry.commit.slice(0, 8)}`, "ok") : chip(entry.syncing ? "copying" : "not checked out", entry.syncing ? "run" : ""),
            entry.synced_at ? h("span", { class: "muted" }, ` refreshed ${ago(entry.synced_at)}`) : null, " ",
            open === entry.name ? null : h("button", { class: "small", onclick: () => setForm(entry.name) }, "Edit"),
            h("div", { class: "mono muted caption wrap" }, entry.source, entry.seen_at ? ` → ${entry.seen_at}` : ""),
            entry.error || entry.note ? h("div", { class: "muted caption wrap" }, entry.error || entry.note) : null,
            open === entry.name ? repoForm(entry) : null),
        ]))
      : open === "new" ? null : emptyState("No related repositories."),
    open === "new" ? repoForm(null) : null,
    h("p", { class: "muted hint" }, "Prefer a local directory. A git URL is copied with the host's git credentials; none are stored here."),
    h("p", { class: "muted hint" }, status.isolation === "docker"
      ? "Agents see them read-only at /context. Refreshed every 15 minutes."
      : "In host mode a directory checkout is writable. A sibling snapshot rejects writes."));
}

// The skills folder, read-only here.
function skillsPanel({ skills, steps }) {
  const label = (id) => steps.find((step) => step.id === id)?.label ?? id;
  return h("section", { class: "panel" },
    h("div", { class: "row between heading" }, h("h2", {}, "Skills"), h("a", { href: "#/skills" }, "Manage skills")),
    skills.length
      ? h("div", { class: "table-wrap" }, h("table", {},
          h("thead", {}, h("tr", {}, ["Skill", "Steps that get it"].map((text) => h("th", {}, text)))),
          h("tbody", {}, skills.map((skill) => h("tr", {},
            h("td", {}, h("strong", {}, skill.name), h("div", { class: "muted measure" }, skill.description || "No description")),
            h("td", {}, skill.stages.length ? skill.stages.map(label).join(", ") : h("span", { class: "muted" }, "none")))))))
      : emptyState("No skills yet."));
}
