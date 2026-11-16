// Flows: browse everything under .jaiph, edit a file with compile errors as
// you type, see its graph, and ask an agent to change the workflows.

import { api, attempt, Unauthorized } from "../lib/api.js";
import { h, toast } from "../lib/dom.js";
import { chip } from "../lib/format.js";
import { drawGraph, graphLegend, zoomButtons } from "../lib/graph.js";
import { hooks, paint, ui, view } from "../lib/state.js";
import { banners } from "./chrome.js";
import { editor } from "./editor.js";

const DEFAULT_FILE = ".jaiph/factory/flows/factory.jh";

async function openFile(path) {
  const flow = ui.flow;
  if (flow.path === path && flow.loaded) return;
  flow.path = path;
  flow.loaded = false;
  flow.error = "";
  flow.diagnostics = null;
  flow.save = null;
  try {
    const file = await api(`/files?path=${encodeURIComponent(path)}`);
    flow.content = file.content;
    flow.draft = file.content;
    flow.loaded = true;
  } catch (error) {
    if (error instanceof Unauthorized) throw error;
    flow.error = error.message;
  }
  flow.version += 1;
}

async function checkDraft() {
  const flow = ui.flow;
  if (!flow.loaded || !flow.path.endsWith(".jh")) return;
  const sent = flow.draft;
  try {
    const result = await api("/files/check", { path: flow.path, content: sent });
    if (sent !== flow.draft) return;
    flow.diagnostics = result.diagnostics;
  } catch (error) {
    flow.diagnostics = [{ here: true, line: 1, col: 1, path: flow.path, code: "", message: error.message }];
  }
  flow.repaint?.();
  renderDiagnostics();
}

function renderDiagnostics() {
  const flow = ui.flow;
  const box = view.querySelector("#diagnostics");
  if (!box) return;
  const list = flow.diagnostics;
  const dirty = flow.draft !== flow.content;
  const save = view.querySelector("#save-file");
  if (save) save.disabled = !dirty || Boolean(list?.length) || flow.save?.status === "running";
  const state = view.querySelector("#file-state");
  if (state) state.replaceChildren(dirty ? chip("unsaved changes", "you") : chip("saved", "ok"));
  if (!flow.path.endsWith(".jh")) return box.replaceChildren();
  if (list === null) return box.replaceChildren(h("span", { class: "muted" }, "Compiling…"));
  if (list.length === 0) return box.replaceChildren(chip("compiles", "ok"));
  return box.replaceChildren(h("ul", { class: "problems" }, list.map((item) =>
    h("li", {}, h("code", {}, `${item.here ? "" : `${item.path}:`}${item.line}:${item.col}`), " ", item.code ? h("strong", {}, `${item.code} `) : null, item.message))));
}

async function saveFile() {
  const flow = ui.flow;
  if (flow.draft === flow.content || flow.save?.status === "running") return;
  try {
    const { run_id: runId } = await api("/files/save", { files: [{ path: flow.path, content: flow.draft }] });
    flow.save = { run_id: runId, status: "running", saved: flow.draft };
    hooks.refresh(true);
  } catch (error) {
    if (error instanceof Unauthorized) hooks.login();
    else toast(error.message, true);
  }
}

async function pollSave() {
  const flow = ui.flow;
  if (flow.save?.status !== "running") return;
  const record = await api(`/files/saves/${flow.save.run_id}`);
  if (record.status === "running") return;
  flow.save = { ...flow.save, ...record };
  if (record.status === "succeeded") {
    flow.content = flow.save.saved;
    toast(`Saved as commit ${String(record.commit).slice(0, 10)}`);
  }
}

function fileTree(files, current) {
  const rows = [];
  for (const entry of files) {
    const depth = entry.path.split("/").length - 2;
    const name = entry.path.split("/").pop();
    const pad = `padding-left:${8 + depth * 14}px`;
    if (entry.dir) rows.push(h("div", { class: "tree-dir", style: pad }, `${name}/`));
    else if (entry.editable) rows.push(h("a", { class: "tree-file", style: pad, href: `#/flows/${entry.path}`, "aria-current": entry.path === current ? "page" : null }, name));
    else rows.push(h("span", { class: "tree-file muted", style: pad, title: "Binary or too large to edit here" }, name));
  }
  rows.push(h("a", { class: "tree-file link", style: "padding-left:8px", href: "#/runs" }, "runs/ → Runs page"));
  rows.push(h("a", { class: "tree-file link", style: "padding-left:8px", href: "#/issues" }, "factory/state/ → Issues page"));
  return h("nav", { class: "tree", "aria-label": "Files under .jaiph" }, h("div", { class: "tree-dir", style: "padding-left:8px" }, ".jaiph/"), rows);
}

async function loadShipped(item) {
  const flow = ui.flow;
  try {
    await openFile(item.path);
    if (!flow.loaded) {
      // The shipped file is new: it does not exist in this repository yet.
      flow.content = "";
      flow.loaded = true;
      flow.error = "";
    }
    flow.draft = (await api(`/files/shipped?path=${encodeURIComponent(item.shipped)}`)).content;
    flow.tab = "edit";
    flow.diagnostics = null;
    flow.version += 1;
    if (location.hash !== `#/flows/${item.path}`) location.hash = `#/flows/${item.path}`;
    else hooks.refresh(true);
  } catch (error) {
    toast(error.message, true);
  }
}

export async function flowsView(arg) {
  const flow = ui.flow;
  const [status, listing] = await Promise.all([api("/status"), api("/files")]);
  ui.status = status;
  const wanted = arg || flow.path || DEFAULT_FILE;
  // A commit landed in the clone: reload the open file unless it has edits.
  if (flow.head && flow.head !== listing.head && flow.draft === flow.content && flow.save?.status !== "running") flow.loaded = false;
  flow.head = listing.head;
  await openFile(wanted);
  await pollSave();
  const defs = flow.loaded && flow.path.endsWith(".jh")
    ? [...flow.content.matchAll(/^(?:export\s+)?def\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/gm)].map((match) => ({ name: match[1], params: match[2] }))
    : [];
  if (!defs.some((def) => def.name === flow.def)) flow.def = defs.find((def) => def.name === "build")?.name ?? defs[0]?.name ?? "";

  paint([listing.files.length, listing.head, listing.drift, flow.path, flow.version, flow.tab, flow.def, flow.depth, flow.save, flow.error, flow.prompting, status.clone.busy, status.setup, status.usage.state, status.usage.probing], () => {
    flow.onChange = () => {
      flow.diagnostics = null;
      renderDiagnostics();
      clearTimeout(flow.timer);
      flow.timer = setTimeout(checkDraft, 500);
    };
    flow.onSave = saveFile;
    const tab = (key, label) => h("button", { role: "tab", "aria-selected": String(flow.tab === key), onclick: () => { flow.tab = key; hooks.refresh(true); } }, label);
    let body;
    if (flow.error) body = h("div", { class: "empty" }, flow.error);
    else if (!flow.loaded) body = h("div", { class: "empty" }, "Loading…");
    else if (flow.tab === "graph" && defs.length) {
      const holder = h("div", { class: "graph" }, "Drawing…");
      drawGraph(holder, { source: flow.path, def: flow.def, depth: flow.depth }, null);
      const chosen = defs.find((def) => def.name === flow.def);
      body = [
        h("div", { class: "row", style: "margin-bottom:10px;justify-content:space-between" },
          h("span", { class: "row" },
            h("label", { style: "margin:0" }, "Def ", h("select", { onchange: (event) => { flow.def = event.target.value; hooks.refresh(true); } }, defs.map((def) => h("option", { value: def.name, selected: def.name === flow.def }, def.name)))),
            h("span", { class: "mono muted" }, `(${chosen?.params ?? ""})`)),
          h("span", { class: "row" },
            h("label", { class: "depth-control", style: "margin:0" }, "Depth ", h("select", { onchange: (event) => { flow.depth = event.target.value; hooks.refresh(true); } }, ["1", "2", "3", "all"].map((depth) => h("option", { value: depth, selected: depth === flow.depth }, depth)))),
            zoomButtons())),
        graphLegend(false),
        holder,
        flow.draft !== flow.content ? h("p", { class: "muted" }, "The graph shows the saved file, not your unsaved changes.") : null,
      ];
    } else {
      const failed = flow.save && flow.save.status !== "running" && flow.save.status !== "succeeded";
      body = [
        editor(flow),
        h("div", { class: "row", style: "margin-top:10px;justify-content:space-between;align-items:flex-start" },
          h("div", { id: "diagnostics", style: "flex:1;min-width:0" }),
          h("span", { class: "row" },
            flow.save?.status === "running" ? chip("validating and committing", "run", true) : null,
            h("button", { class: "small", onclick: () => { flow.draft = flow.content; flow.version += 1; flow.save = null; flow.diagnostics = null; hooks.refresh(true); } }, "Discard changes"),
            h("button", { class: "primary", id: "save-file", onclick: saveFile }, "Save"))),
        failed ? h("div", { class: "banner bad", style: "margin-top:10px" }, "Not saved. The clone is unchanged.", h("pre", { class: "out" }, flow.save.error)) : null,
        h("p", { class: "muted", style: "margin-bottom:0" }, flow.path.startsWith(".jaiph/factory/flows/")
          ? "Saving validates the workflows (they compile, factory.jh keeps the defs the factory calls, the flow tests pass) and then commits to the factory's clone. An invalid edit is refused and the running version stays."
          : "Saving commits this file to the factory's clone."),
      ];
      queueMicrotask(() => {
        renderDiagnostics();
        if (flow.diagnostics === null) checkDraft();
      });
    }
    const promptForm = flow.prompting ? h("form", { class: "panel", onsubmit: (event) => {
      event.preventDefault();
      attempt(async () => {
        const issue = await api("/files/prompt", { instruction: event.target.instruction.value });
        flow.prompting = false;
        location.hash = `#/issue/${issue.id}`;
      }, "An agent is editing the workflows");
    } },
      h("h2", {}, "Edit the workflows with a prompt"),
      h("p", { class: "muted", style: "margin-top:0" }, "An agent reads the whole repository but may change only files under .jaiph/. Its patch is refused if it touches anything else, and it always comes to you for review before it lands."),
      h("textarea", { name: "instruction", required: true, "data-keep": "flow-prompt", placeholder: "For example: make the reviewing agent also reject patches that add a TODO comment." }),
      h("div", { class: "row", style: "margin-top:10px" }, h("button", { class: "primary", type: "submit" }, "Start"),
        h("button", { type: "button", onclick: () => { flow.prompting = false; hooks.refresh(true); } }, "Cancel"))) : null;

    return [
      h("div", { class: "head" },
        h("div", {}, h("h1", {}, "Flows"),
          h("p", {}, "The factory's work is written in Jaiph and lives in this repository's .jaiph directory. Edit it here; agents working on issues cannot.")),
        h("button", { class: "primary", onclick: () => { flow.prompting = true; hooks.refresh(true); } }, "Edit with a prompt")),
      banners(),
      listing.drift.length ? h("div", { class: "banner" },
        `This factory version ships ${listing.drift.length} workflow file(s) that differ from the ones copied into this repository. Nothing is overwritten for you. Load one into the editor, review it, and save: `,
        listing.drift.map((item) => h("button", { class: "small", style: "margin:2px 4px 2px 0", onclick: () => loadShipped(item) },
          `${item.shipped}${item.edited_here ? " (you edited this one)" : ""}`))) : null,
      promptForm,
      h("div", { class: "grid flows-grid" },
        h("section", { class: "panel" }, h("h2", {}, "Files"), fileTree(listing.files, flow.path)),
        h("section", { class: "panel", style: "min-width:0" },
          h("div", { class: "row", style: "justify-content:space-between;margin-bottom:10px" },
            h("h2", { class: "mono", style: "margin:0" }, flow.path),
            // Filled here, not only by the editor, so the header keeps its height on
            // both tabs.
            h("span", { id: "file-state" }, flow.loaded ? (flow.draft !== flow.content ? chip("unsaved changes", "you") : chip("saved", "ok")) : null)),
          defs.length ? h("div", { class: "tabs", role: "tablist" }, tab("edit", "Editor"), tab("graph", `Graph (${defs.length} defs)`)) : null,
          body)),
    ];
  });
}
