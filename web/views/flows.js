// Flows: browse everything under .jaiph, edit a file with compile errors as
// you type, see its graph, and ask an agent to change the workflows.

import { api, attempt, commitChange, Unauthorized } from "../lib/api.js";
import { emptyState, failureText, h, pageError, tabAttrs, tabKeys, toast } from "../lib/dom.js";
import { chip } from "../lib/format.js";
import { drawGraph, graphLegend, zoomButtons } from "../lib/graph.js";
import { hooks, paint, ui, view } from "../lib/state.js";
import { banners } from "./chrome.js";
import { commandButton } from "./parts.js";
import { editor } from "./editor.js";

// The workflows directory comes from the server ("flows" setting).
const DEFAULT_FLOWS = ".jaiph/factory/flows";

async function openFile(path) {
  const flow = ui.flow;
  if (flow.path === path && flow.loaded) return;
  flow.path = path;
  flow.loaded = false;
  flow.error = "";
  flow.diagnostics = null;
  flow.save = null;
  flow.saveError = "";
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
  flow.saveError = "";
  try {
    const { run_id: runId } = await api("/files/save", { files: [{ path: flow.path, content: flow.draft }] });
    flow.save = { run_id: runId, status: "running", saved: flow.draft };
    hooks.refresh(true);
  } catch (error) {
    if (error instanceof Unauthorized) hooks.login();
    else {
      // The error stays next to Save and the draft is untouched.
      flow.saveError = error.message;
      hooks.refresh(true);
    }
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
    const pad = `--depth:${depth}`;
    if (entry.dir) rows.push(h("div", { class: "tree-dir", style: pad }, `${name}/`));
    else if (entry.editable) rows.push(h("a", { class: "tree-file", style: pad, href: `#/flows/${entry.path}`, "aria-current": entry.path === current ? "page" : null }, name));
    else rows.push(h("span", { class: "tree-file muted", style: pad, title: "Binary or too large to edit here" }, name));
  }
  rows.push(h("a", { class: "tree-file link", href: "#/runs" }, "runs/ → Runs page"));
  rows.push(h("a", { class: "tree-file link", href: "#/issues" }, "factory/state/ → Issues page"));
  return h("nav", { class: "tree", "aria-label": "Files under .jaiph" }, h("div", { class: "tree-dir" }, ".jaiph/"), rows);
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
    pageError(error.message);
  }
}

export async function flowsView(arg) {
  const flow = ui.flow;
  const [status, listing] = await Promise.all([api("/status"), api("/files")]);
  ui.status = status;
  flow.flowsDir = listing.flows || DEFAULT_FLOWS;
  const wanted = arg || flow.path || `${flow.flowsDir}/factory.jh`;
  // A commit landed in the clone: reload the open file unless it has edits.
  if (flow.head && flow.head !== listing.head && flow.draft === flow.content && flow.save?.status !== "running") flow.loaded = false;
  flow.head = listing.head;
  await openFile(wanted);
  await pollSave();
  const defs = flow.loaded && flow.path.endsWith(".jh")
    ? [...flow.content.matchAll(/^(?:export\s+)?def\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/gm)].map((match) => ({ name: match[1], params: match[2] }))
    : [];
  if (!defs.some((def) => def.name === flow.def)) flow.def = defs.find((def) => def.name === "build")?.name ?? defs[0]?.name ?? "";

  paint([listing.files.length, listing.head, listing.drift, flow.path, flow.version, flow.tab, flow.def, flow.depth, flow.save, flow.saveError, flow.error, flow.prompting, status.clone.busy, status.setup, status.usage.state, status.usage.probing], () => {
    flow.onChange = () => {
      flow.diagnostics = null;
      view.querySelector("#save-error")?.replaceChildren();
      flow.saveError = "";
      renderDiagnostics();
      clearTimeout(flow.timer);
      flow.timer = setTimeout(checkDraft, 500);
    };
    flow.onSave = saveFile;
    const tab = (key, label) => h("button", { ...tabAttrs(flow.tab === key, "flow-panel"), onclick: () => { flow.tab = key; hooks.refresh(true); } }, label);
    let body;
    if (flow.error) body = emptyState(flow.error);
    else if (!flow.loaded) body = emptyState("Loading…");
    else if (flow.tab === "graph" && defs.length) {
      const holder = h("div", { class: "graph" }, "Drawing…");
      drawGraph(holder, { source: flow.path, def: flow.def, depth: flow.depth }, null);
      const chosen = defs.find((def) => def.name === flow.def);
      body = [
        h("div", { class: "row between heading" },
          h("span", { class: "row" },
            h("label", { class: "inline" }, "Flow ", h("select", { onchange: (event) => { flow.def = event.target.value; hooks.refresh(true); } }, defs.map((def) => h("option", { value: def.name, selected: def.name === flow.def }, def.name)))),
            h("span", { class: "mono muted" }, `(${chosen?.params ?? ""})`)),
          h("span", { class: "row" },
            h("label", { class: "depth-control inline" }, "Depth ", h("select", { onchange: (event) => { flow.depth = event.target.value; hooks.refresh(true); } }, ["1", "2", "3", "all"].map((depth) => h("option", { value: depth, selected: depth === flow.depth }, depth)))),
            zoomButtons())),
        graphLegend(false),
        holder,
        flow.draft !== flow.content ? h("p", { class: "note" }, "The graph shows the saved file.") : null,
      ];
    } else {
      const failed = flow.save && flow.save.status !== "running" && flow.save.status !== "succeeded";
      const saveFailure = flow.saveError || (failed ? "Not saved. The factory copy is unchanged." : "");
      body = [
        editor(flow),
        h("div", { class: "row between top actions" },
          h("div", { id: "diagnostics", class: "grow" }),
          h("span", { class: "row" },
            flow.save?.status === "running" ? chip("validating and committing", "run", true) : null,
            h("button", { class: "small", onclick: () => { flow.draft = flow.content; flow.version += 1; flow.save = null; flow.saveError = ""; flow.diagnostics = null; hooks.refresh(true); } }, "Discard"),
            h("button", { class: "primary", id: "save-file", onclick: saveFile }, "Save"))),
        h("div", { id: "save-error" }, saveFailure ? h("div", { class: "field-error", role: "alert" }, saveFailure,
          failed && !flow.saveError ? failureText(flow.save.error) : flow.saveError ? " Your edits are kept." : null) : null),
        h("p", { class: "note" }, flow.path.startsWith(`${flow.flowsDir}/`)
          ? "Saving checks the workflows, then commits. An invalid edit is refused."
          : "Saving commits this file to the factory copy."),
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
      h("h2", {}, "Edit with a prompt"),
      h("p", { class: "note" }, "An agent may change only .jaiph/. Its patch comes to you for review."),
      h("textarea", { name: "instruction", required: true, "data-keep": "flow-prompt", placeholder: "What should the workflows do differently?" }),
      h("div", { class: "row actions" }, h("button", { type: "submit" }, "Start"),
        commandButton({ type: "button", "data-cancel": "", onclick: () => { flow.prompting = false; hooks.refresh(true); } }, "Cancel", "cancel"))) : null;

    return [
      h("div", { class: "head" },
        h("div", {}, h("h1", {}, "Flows"),
          h("p", {}, "The factory's workflows, in .jaiph. Agents working on issues cannot edit them.")),
        h("button", { onclick: () => { flow.prompting = true; hooks.refresh(true); } }, "Edit with a prompt")),
      banners(),
      listing.drift.length ? h("details", { class: "banner" },
        h("summary", {}, `${listing.drift.length} shipped workflow file(s) differ from yours`),
        h("p", { class: "muted hint" }, "The factory runs your copies. Keep yours, or open a shipped version as a draft to compare and save it."),
        h("div", { class: "row actions" },
          h("button", { class: "small primary", onclick: () => commitChange("/files/keep", {}, "Kept your workflows") }, "Keep mine"),
          h("details", { class: "menu" }, h("summary", {}, "Compare"),
            listing.drift.map((item) => h("button", { class: "small", onclick: () => loadShipped(item) },
              `${item.shipped}${item.edited_here ? " (you edited this one)" : ""}`))))) : null,
      promptForm,
      h("div", { class: "grid flows-grid" },
        h("section", { class: "panel" }, h("h2", {}, "Files"), fileTree(listing.files, flow.path)),
        h("section", { class: "panel pane" },
          h("div", { class: "row between heading" },
            h("h2", { class: "mono flat" }, flow.path),
            // Filled here, not only by the editor, so the header keeps its height on
            // both tabs.
            h("span", { id: "file-state" }, flow.loaded ? (flow.draft !== flow.content ? chip("unsaved changes", "you") : chip("saved", "ok")) : null)),
          defs.length ? h("div", { class: "tabs", role: "tablist", onkeydown: tabKeys }, tab("edit", "Editor"), tab("graph", `Graph (${defs.length} flows)`)) : null,
          h("div", { id: "flow-panel", role: "tabpanel" }, body))),
    ];
  });
}
