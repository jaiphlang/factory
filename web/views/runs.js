// The run journal: every run on disk, and one run with its steps, output,
// graph, log and artifacts.

import { api, attempt } from "../lib/api.js";
import { emptyState, h, tabAttrs, tabKeys } from "../lib/dom.js";
import { chip, clock, live, runChip, span, took } from "../lib/format.js";
import { drawGraph, graphLegend, zoomButtons } from "../lib/graph.js";
import { hooks, paint, ui } from "../lib/state.js";

function issueLink(id, stopRow = false) {
  const href = `#/issue/${id}`;
  return h("a", {
    href,
    onclick: stopRow
      ? (event) => {
          event.stopPropagation?.();
          location.hash = href;
        }
      : undefined,
  }, id);
}

export async function runsView() {
  const [status, list] = await Promise.all([api("/status"), api("/runs?limit=100")]);
  ui.status = status;
  paint(list, () => [
    h("div", { class: "head" }, h("div", {},
      h("p", {}, `${list.total} on disk, newest first, including runs started from the command line.`))),
    h("section", { class: "panel" },
      list.runs.length ? h("table", {},
        h("thead", {}, h("tr", {}, ["Started", "Issue", "Flow", "Source", "Status", "Steps", "Took"].map((label) => h("th", {}, label)))),
        h("tbody", {}, list.runs.map((run) =>
          h("tr", { class: "link", onclick: () => (location.hash = `#/run/${encodeURIComponent(run.key)}`) },
            h("td", {}, h("a", { href: `#/run/${encodeURIComponent(run.key)}` }, clock(run.started_at))),
            h("td", { class: "mono" }, run.issue ? issueLink(run.issue, true) : "—"),
            h("td", { class: "mono" }, run.def),
            h("td", { class: "mono muted" }, run.source), h("td", {}, runChip(run.status)),
            h("td", {}, `${run.steps}${run.failed_steps ? ` (${run.failed_steps} failed)` : ""}${run.prompts ? ` · ${run.prompts} prompt(s)` : ""}`),
            h("td", {}, run.ended_at ? span(run.started_at, run.ended_at) : live(run.started_at))))))
        : emptyState("No runs yet.")),
  ]);
}

// A run in neither the runs directory nor the archive: a plain state, not an error.
export function missingRun(key) {
  return [
    h("div", { class: "head" }, h("div", {}, h("h1", {}, "Run not found"))),
    h("section", { class: "panel" }, emptyState(`No run ${key.replace("~", " / ")} in the runs directory or the archive.`, h("a", { href: "#/runs" }, "Go to Runs"))),
  ];
}

export async function runView(key) {
  const run = await api(`/runs/${encodeURIComponent(key)}`).catch((error) => {
    if (error.status === 404) return null;
    throw error;
  });
  ui.status = await api("/status");
  if (!run) return paint(["missing", key], () => missingRun(key));
  if (ui.step && !run.steps.some((step) => step.seq === ui.step)) ui.step = null;
  const selected = run.steps.find((step) => step.seq === ui.step) ?? null;
  const output = selected && selected.kind !== "def"
    ? await Promise.all(["out", "err"].map((stream) => api(`/runs/${encodeURIComponent(key)}/steps/${selected.seq}/${stream}`).catch(() => null)))
    : null;

  paint([run, ui.runTab, ui.step, output?.map((part) => part?.size)], () => {
    const tab = (name, label) => h("button", { ...tabAttrs(ui.runTab === name, "run-panel"), onclick: () => { ui.runTab = name; hooks.redraw(); } }, label);
    const stepRow = (step) => {
      const tone = step.status === null ? (run.status === "running" ? "run" : "bad") : step.status === 0 ? "ok" : "bad";
      const mark = { ok: "✓", bad: "✗", run: "●" }[tone];
      const args = step.kind === "prompt" ? [step.backend, step.model].filter(Boolean).join(" ") : step.params.map(([, value]) => String(value).replace(/\s+/g, " ").slice(0, 28)).join(", ");
      return h("button", { class: "step", style: `--depth:${step.depth}`, "aria-pressed": String(ui.step === step.seq), onclick: () => { ui.step = step.seq; hooks.redraw(); } },
        h("span", { class: `mark ${tone}` }, mark), h("span", { class: `kind ${step.kind}` }, step.kind),
        h("span", { class: "name" }, step.name, args ? h("span", { class: "args" }, ` (${args})`) : null),
        h("span", { class: "took" }, typeof step.elapsed_ms === "number" ? took(step.elapsed_ms) : live(step.started_at)));
    };
    const body = () => {
      if (ui.runTab === "graph") {
        const holder = h("div", { class: "graph" }, "Drawing…");
        if (run.graphable) drawGraph(holder, { source: run.source, def: run.def, depth: "3" }, run.steps).catch(() => {}); // a cache miss: the network draw follows
        else holder.replaceChildren(emptyState(`The source file ${run.source} is not available to graph.`));
        return h("section", { class: "panel" }, h("div", { class: "row spread" }, graphLegend(true), zoomButtons()), holder);
      }
      if (ui.runTab === "artifacts") {
        return h("section", { class: "panel" }, run.artifacts.length
          ? h("table", {}, h("tbody", {}, run.artifacts.map((artifact) => h("tr", {},
              h("td", { class: "mono" }, h("a", { href: `/api/runs/${encodeURIComponent(key)}/artifacts/${artifact.path.split("/").map(encodeURIComponent).join("/")}`, download: true }, artifact.path)),
              h("td", { class: "muted right" }, `${artifact.size.toLocaleString()} bytes`)))))
          : emptyState("This run published no artifacts."));
      }
      if (ui.runTab === "log") {
        return h("section", { class: "panel" }, run.timeline.length
          ? h("ul", { class: "log" }, run.timeline.map((entry) => h("li", {}, h("time", {}, new Date(entry.at).toLocaleTimeString()),
              h("span", { class: `mono${entry.type === "LOGERR" ? " log-err" : entry.type === "LOGWARN" ? " log-warn" : ""}` }, entry.message))))
          : emptyState("This run logged nothing."));
      }
      return h("div", { class: "split" },
        h("section", { class: "panel steps-list" }, run.steps.map(stepRow)),
        h("section", { class: "panel" }, selected
          ? [h("h2", {}, `${selected.kind} ${selected.name}`),
              selected.preview ? [h("label", {}, "Prompt (start)"), h("pre", { class: "out fit" }, selected.preview)] : null,
              selected.params.length ? h("dl", { class: "facts spaced" }, selected.params.map(([name, value]) => [h("dt", { class: "mono" }, name), h("dd", { class: "mono" }, String(value).slice(0, 600))])) : null,
              output ? [
                output.includes(null) ? h("p", { class: "note error", role: "status" }, "Output could not be read. Select the step again to retry.") : null,
                h("label", {}, "stdout"), h("pre", { class: "out fit" }, output[0]?.text || "(empty)"),
                output[1]?.text ? [h("label", { class: "spaced" }, "stderr"), h("pre", { class: "out fit" }, output[1].text)] : null,
              ] : h("p", { class: "muted" }, "This flow has no output of its own. Select one of its steps.")]
          : emptyState("Select a step to read its output.")));
    };
    return [
      h("div", { class: "head" },
        h("div", {},
          h("div", { class: "row crumbs" }, h("a", { href: "#/runs", class: "muted" }, "Runs"), h("span", { class: "muted" }, "/"), h("span", { class: "mono" }, key.replace("~", " / "))),
          h("h1", {}, h("span", { class: "mono" }, run.def), h("span", { class: "muted" }, ` in ${run.source}`)),
          h("div", { class: "row meta" }, runChip(run.status), run.archived ? chip("archived") : null, run.issue ? issueLink(run.issue) : null,
            h("span", { class: "muted" }, `started ${clock(run.started_at)}`),
            run.ended_at ? h("span", { class: "muted" }, `took ${span(run.started_at, run.ended_at)}`) : h("span", { class: "muted" }, live(run.started_at)),
            h("span", { class: "mono muted" }, run.run_id))),
        run.cancellable ? h("button", { class: "danger", onclick: () => attempt(() => api(`/runs/${encodeURIComponent(key)}/cancel`, {}), "Cancel requested") }, "Cancel run") : null),
      h("div", { class: "tabs", role: "tablist", onkeydown: tabKeys }, tab("steps", `Steps (${run.steps.length})`), tab("graph", "Graph"), tab("log", `Log (${run.timeline.length})`), tab("artifacts", `Artifacts (${run.artifacts.length})`)),
      h("div", { id: "run-panel", role: "tabpanel" }, body()),
    ];
  });
}
