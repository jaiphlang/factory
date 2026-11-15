// Jaiph Factory UI. One file, no build step, no framework. Every piece of
// text that comes from a task, an agent, or a run is inserted as a text node;
// nothing from the API is ever parsed as HTML.

const view = document.getElementById("view");
const MERMAID_CDN = "https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.min.js";

// ---- small DOM kit --------------------------------------------------------

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === false || value === null || value === undefined) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "class") node.className = value;
    else if (key === "value") node.value = value;
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function toast(message, bad = false) {
  const node = document.getElementById("toast");
  node.textContent = message;
  node.className = `show${bad ? " bad" : ""}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (node.className = ""), bad ? 7000 : 2500);
}

class Unauthorized extends Error {}

async function api(path, body) {
  const response = await fetch(`/api${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    // Plain-text endpoints (the reviewed diff) return text.
  }
  if (response.status === 401) throw new Unauthorized();
  if (!response.ok) throw new Error(data?.error ?? `request failed (${response.status})`);
  return data;
}

async function attempt(work, done) {
  try {
    await work();
    if (done) toast(done);
    await refresh(true);
  } catch (error) {
    if (error instanceof Unauthorized) return showLogin();
    toast(error.message, true);
  }
}

// ---- formatting -------------------------------------------------------------

function ago(iso) {
  if (!iso) return "";
  const seconds = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 0) return until(iso);
  if (seconds < 45) return "just now";
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

function until(iso) {
  const seconds = Math.round((Date.parse(iso) - Date.now()) / 1000);
  if (seconds < 60) return "in under a minute";
  if (seconds < 3600) return `in ${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `in ${Math.round(seconds / 3600)}h`;
  return `in ${Math.round(seconds / 86400)}d`;
}

function clock(iso) {
  return iso ? new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
}

// Run-level times come from journal timestamps, which have one-second
// resolution, so a zero difference means "under a second", not "instant".
function span(startIso, endIso) {
  const ms = Date.parse(endIso) - Date.parse(startIso);
  return ms < 1000 ? "under 1s" : took(ms);
}

function took(ms) {
  if (ms === null || ms === undefined) return "";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}

const STATE = {
  proposed: ["Proposed", "you"],
  queued: ["Queued", ""],
  triaging: ["Triaging", "run"],
  needs_info: ["Needs your answer", "you"],
  plan_review: ["Plan review", "you"],
  ready: ["Ready to build", ""],
  building: ["Building", "run"],
  built: ["Waiting to merge", ""],
  merging: ["Review & merge", "run"],
  review: ["Your review", "you"],
  approved: ["Approved", ""],
  landing: ["Landing", "run"],
  done: ["Done", "ok"],
  reverted: ["Reverted", ""],
  rejected: ["Rejected", ""],
  attention: ["Needs attention", "bad"],
};
const RUN_TONE = { running: "run", succeeded: "ok", failed: "bad", interrupted: "bad", cancelled: "" };
const SEVERITY_TONE = { critical: "bad", high: "bad", medium: "you", low: "", info: "" };

function chip(text, tone = "", live = false) {
  return h("span", { class: `chip ${tone}` }, live ? h("span", { class: "dot" }) : null, text);
}

function stateChip(state) {
  const [label, tone] = STATE[state] ?? [state, ""];
  return chip(label, tone, tone === "run");
}

function runChip(status) {
  return chip(status, RUN_TONE[status] ?? "", status === "running");
}

// A deliberately small Markdown subset: headings, bullets, fenced code,
// inline code and bold. Built from text nodes, so input cannot inject markup.
function inline(text) {
  const parts = [];
  for (const piece of text.split(/(`[^`]+`|\*\*[^*]+\*\*)/)) {
    if (piece.startsWith("`") && piece.length > 2) parts.push(h("code", {}, piece.slice(1, -1)));
    else if (piece.startsWith("**") && piece.length > 4) parts.push(h("strong", {}, piece.slice(2, -2)));
    else if (piece) parts.push(piece);
  }
  return parts;
}

function prose(text) {
  const root = h("div", { class: "prose" });
  const lines = String(text ?? "").split("\n");
  let list = null;
  let paragraph = [];
  const flush = () => {
    if (paragraph.length) root.append(h("p", {}, inline(paragraph.join(" "))));
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim().startsWith("```")) {
      flush();
      list = null;
      const code = [];
      for (index += 1; index < lines.length && !lines[index].trim().startsWith("```"); index += 1) code.push(lines[index]);
      root.append(h("pre", {}, code.join("\n")));
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      list = null;
      root.append(h(heading[1].length <= 2 ? "h3" : "h4", {}, inline(heading[2])));
    } else if (bullet) {
      flush();
      if (!list) root.append((list = h("ul")));
      list.append(h("li", {}, inline(bullet[1])));
    } else if (!line.trim()) {
      flush();
      list = null;
    } else {
      list = null;
      paragraph.push(line.trim());
    }
  }
  flush();
  return root;
}

function diffView(text) {
  const root = h("div");
  const lines = text.split("\n");
  if (lines.length > 6000) root.append(h("p", { class: "muted" }, `Showing the first 6000 of ${lines.length} lines.`));
  let body = null;
  for (const line of lines.slice(0, 6000)) {
    if (line.startsWith("diff --git")) {
      const name = / b\/(.*)$/.exec(line)?.[1] ?? line;
      body = h("div", { class: "diff-body" });
      root.append(h("details", { class: "diff-file", open: true }, h("summary", {}, name), body));
      continue;
    }
    if (!body) continue;
    // `git format-patch` ends the mail with "-- " and a version line.
    if (line === "-- ") break;
    if (/^(index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(line)) continue;
    const kind = line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
    body.append(h("div", { class: kind }, line || " "));
  }
  if (!root.querySelector(".diff-file")) root.append(h("div", { class: "empty" }, "The diff is empty."));
  return root;
}

// ---- state shared across views ------------------------------------------------

const ui = {
  status: null, inboxFilter: "open", runTab: "steps", step: null, zoom: 1,
  ext: { form: "", draft: null, saving: false, kind: "http" },
  flow: { path: "", loaded: false, content: "", draft: "", head: "", version: 0, diagnostics: null, save: null, tab: "edit", def: "build", depth: "2", error: "", prompting: false },
};
let lastSignature = "";
let currentRoute = "";

function route() {
  const [name = "", ...rest] = location.hash.replace(/^#\/?/, "").split("/");
  return { name: name || "floor", arg: rest.map(decodeURIComponent).join("/") };
}

// Re-rendering replaces the DOM, so carry over whatever the human is typing.
function keepInputs(render) {
  const kept = new Map();
  let focused = null;
  for (const node of view.querySelectorAll("[data-keep]")) {
    kept.set(node.dataset.keep, node.value);
    if (node === document.activeElement) focused = { key: node.dataset.keep, start: node.selectionStart, end: node.selectionEnd };
  }
  const scroll = window.scrollY;
  render();
  for (const node of view.querySelectorAll("[data-keep]")) {
    if (kept.has(node.dataset.keep)) node.value = kept.get(node.dataset.keep);
    if (focused && focused.key === node.dataset.keep) {
      node.focus();
      try {
        node.setSelectionRange(focused.start, focused.end);
      } catch {
        // Not a text control.
      }
    }
  }
  window.scrollTo(0, scroll);
}

function paint(signatureSource, build) {
  const signature = JSON.stringify(signatureSource);
  if (signature === lastSignature) return;
  lastSignature = signature;
  keepInputs(() => view.replaceChildren(...[build()].flat(Infinity).filter((node) => node !== null && node !== undefined && node !== false)));
}

// ---- chrome -------------------------------------------------------------------

function renderChrome() {
  const status = ui.status;
  if (!status) return;
  document.getElementById("project").textContent = status.project;
  document.title = `${status.needs_you.length ? `(${status.needs_you.length}) ` : ""}${status.project} · Jaiph Factory`;
  const current = route().name;
  const links = [
    ["floor", "Floor", status.in_flight.length ? chip(String(status.in_flight.length), "run", true) : null],
    ["inbox", "Inbox", status.needs_you.length ? h("span", { class: "count" }, status.needs_you.length) : null],
    ["schedules", "Schedules", null],
    ["runs", "Runs", null],
    ["flows", "Flows", null],
    ["extensions", "Skills & tools", null],
    ["help", "Help", null],
  ];
  const alias = { task: "inbox", run: "runs" };
  document.getElementById("nav").replaceChildren(
    ...links.map(([name, label, badge]) =>
      h("a", { href: `#/${name === "floor" ? "" : name}`, "aria-current": (alias[current] ?? current) === name ? "page" : null }, label, badge),
    ),
  );
  document.getElementById("rail-foot").replaceChildren(...[
    h("div", { class: "row" },
      chip(status.isolation === "docker" ? "docker isolation" : "on host", status.isolation === "docker" ? "ok" : "you"),
      status.demo ? chip("demo agent", "agent") : null,
    ),
    h("div", {}, `${status.budget.used} / ${status.budget.limit} agent runs today`),
    status.usage.last && status.usage.last.session !== null ? h("div", {}, `Claude session ${status.usage.last.session}% used`) : null,
    h("button", {
      class: status.paused ? "go" : "",
      onclick: () => attempt(() => api("/pause", { paused: !status.paused }), status.paused ? "Factory resumed" : "Factory paused"),
    }, status.paused ? "Resume factory" : "Pause factory"),
  ].filter(Boolean));
}

function banners() {
  const status = ui.status;
  const out = [];
  if (status.paused) out.push(h("div", { class: "banner" }, "The factory is paused. Runs in flight finish; nothing new starts until you resume."));
  if (status.budget.exhausted) out.push(h("div", { class: "banner" }, `Today's budget of ${status.budget.limit} runs is used up. Work resumes as older runs age out of the 24-hour window.`));
  for (const item of status.setup) out.push(h("div", { class: "banner" }, item.text, " ", h("a", { href: "#/" }, "Open settings")));
  if (status.usage.state === "holding") {
    out.push(h("div", { class: "banner" }, `Waiting for Claude capacity: ${status.usage.last.detail}. Runs in flight finish; no new agent work starts.`,
      status.usage.next_check_at ? ` Next check ${until(status.usage.next_check_at)}.` : "",
      status.usage.last.resets ? ` Session resets ${status.usage.last.resets}.` : ""));
  }
  if (status.clone.sync_error) {
    out.push(h("div", { class: "banner bad" }, `The factory's clone could not take the new commits from your ${status.base_branch}: ${status.clone.sync_error} Merging and landing wait until this is fixed. `,
      h("button", { class: "small", onclick: () => attempt(() => api("/clone/sync", {}), "Trying the sync again") }, "Try again")));
  }
  if (status.last_error) out.push(h("div", { class: "banner bad" }, `Last tick failed: ${status.last_error}`));
  return out;
}

// ---- floor ----------------------------------------------------------------------

const STATIONS = [
  ["Inbox", ["proposed", "queued", "needs_info"], "arrives"],
  ["Triage", ["triaging"], "agent plans"],
  ["Plan", ["plan_review"], "you approve"],
  ["Build", ["ready", "building"], "agent writes a patch"],
  ["Merge", ["built", "merging"], "agent reviews, one at a time"],
  ["Review", ["review"], "you decide"],
  ["Land", ["approved", "landing"], "scripts only"],
  ["Done", ["done"], "committed"],
];
const WAITING = ["proposed", "needs_info", "plan_review", "review"];
const RUNNING = ["triaging", "building", "merging", "landing"];

function lineView(counts) {
  return h("div", { class: "line" }, STATIONS.map(([label, states, caption]) => {
    const total = states.reduce((sum, state) => sum + (counts[state] ?? 0), 0);
    const tone = states.some((state) => RUNNING.includes(state) && counts[state]) ? "running"
      : states.some((state) => WAITING.includes(state) && counts[state]) ? "waiting"
      : label === "Done" && total ? "finished"
      : total ? "busy" : "";
    return h("a", { class: `station ${tone}`, href: "#/inbox" }, h("span", { class: "lamp" }, total), h("b", {}, label), h("small", {}, caption));
  }));
}

function taskItem(task) {
  const stats = task.patch ? `${task.patch.files} file(s) +${task.patch.insertions} −${task.patch.deletions}` : "";
  return h("a", { class: "item", href: `#/task/${task.id}` },
    h("span", { class: "id" }, task.id),
    h("span", {},
      h("div", { class: "title" }, task.title),
      h("div", { class: "sub" }, [task.error || task.summary || task.source, stats].filter(Boolean).join(" · ")),
    ),
    h("span", { class: "row" },
      task.type === "flows" ? chip("workflow edit", "agent") : null,
      task.severity ? chip(task.severity, SEVERITY_TONE[task.severity]) : null,
      task.risk ? chip(`${task.risk} risk`, task.risk === "high" ? "bad" : task.risk === "medium" ? "you" : "") : null,
      stateChip(task.state),
    ),
  );
}

async function floorView() {
  const [status, activity] = await Promise.all([api("/status"), api("/activity")]);
  ui.status = status;
  paint([status, activity], () => {
    const env = status.env;
    const setPolicy = (patch) => attempt(() => api("/settings", patch), "Saved");
    const select = (value, options, onchange) =>
      h("select", { onchange: (event) => onchange(event.target.value) }, options.map(([key, label]) => h("option", { value: key, selected: key === String(value) }, label)));
    return [
      h("div", { class: "head" },
        h("div", {}, h("h1", {}, "Factory floor"), h("p", {}, "Work moves left to right. Orange stations are waiting for you; blue ones have an agent working.")),
        h("a", { class: "button primary", href: "#/inbox" }, "New task"),
      ),
      banners(),
      h("section", { class: "panel" }, lineView(status.counts),
        (status.counts.attention || status.counts.rejected || status.counts.reverted) ? h("p", { class: "muted", style: "margin:12px 0 0;text-align:center" },
          `${status.counts.attention ?? 0} need attention · ${status.counts.rejected ?? 0} rejected · ${status.counts.reverted ?? 0} reverted`) : null),
      h("div", { class: "grid cols-2" },
        h("div", {},
          h("section", { class: "panel" }, h("h2", {}, `Needs you (${status.needs_you.length})`),
            status.needs_you.length ? h("div", { class: "list" }, status.needs_you.map(taskItem)) : h("div", { class: "empty" }, "Nothing is waiting for you.")),
          h("section", { class: "panel" }, h("h2", {}, `On the line (${status.in_flight.length})`),
            status.in_flight.length
              ? h("div", { class: "list" }, status.in_flight.map((entry) =>
                  h("a", { class: "item", href: entry.key ? `#/run/${encodeURIComponent(entry.key)}` : "#/runs" },
                    h("span", { class: "id" }, entry.task ?? entry.schedule ?? "—"),
                    h("span", {}, h("div", { class: "title mono" }, entry.def), h("div", { class: "sub" }, `started ${ago(entry.started_at)}`)),
                    chip("running", "run", true))))
              : h("div", { class: "empty" }, "No runs in flight.")),
          h("section", { class: "panel" }, h("h2", {}, "Activity"),
            activity.events.length
              ? h("ul", { class: "timeline" }, activity.events.slice(0, 30).map((event) =>
                  h("li", {}, h("time", {}, ago(event.at)),
                    h("span", {}, event.task ? h("a", { href: `#/task/${event.task}` }, event.task) : null, event.task ? " " : "", event.text, h("span", { class: "muted" }, ` · ${event.by}`)))))
              : h("div", { class: "empty" }, "No activity yet. Add a task to the inbox.")),
        ),
        h("div", {},
          clonePanel(status),
          h("section", { class: "panel" }, h("h2", {}, "Work plane"),
            h("dl", { class: "facts" },
              h("dt", {}, "Isolation"), h("dd", {}, status.isolation === "docker"
                ? chip("Docker: agents see the repository read-only", "ok")
                : chip("host process, not sandboxed", "you")),
              h("dt", {}, "Check command"), h("dd", {},
                h("form", { class: "row", onsubmit: (event) => { event.preventDefault(); setPolicy({ check: event.target.check.value }); } },
                  h("input", { type: "text", name: "check", class: "mono", "data-keep": "check", value: status.check, placeholder: "npm ci && npm test", "aria-label": "Check command", style: "flex:1;min-width:0" }),
                  h("button", { class: "small", type: "submit" }, "Save"))),
              h("dt", {}, "Agent"), h("dd", {},
                status.demo ? "deterministic demo agent" : status.agent ? (status.agent.ok ? chip(`answered ${ago(status.agent.at)}`, "ok") : chip("not reachable", "bad")) : "not tested yet", " ",
                h("button", { class: "small", onclick: () => attempt(() => api("/agent-ping", {}), "Asked the agent to answer") }, "Test")),
              status.agent && !status.agent.ok ? [h("dt", {}, ""), h("dd", { class: "mono" }, status.agent.detail)] : null,
              h("dt", {}, "Claude usage"), h("dd", {}, usageLine(status.usage), " ",
                h("button", { class: "small", onclick: () => attempt(() => api("/usage-probe", {}), "Reading usage") }, "Check now")),
              h("dt", {}, "Config"), h("dd", { class: "mono" }, status.config_file),
              h("dt", {}, "Drop folder"), h("dd", { class: "mono" }, status.drop_folder),
            )),
          h("section", { class: "panel" }, h("h2", {}, "Gates"),
            h("div", { class: "field" }, h("label", {}, "Plans need your approval"),
              select(status.policy.plan_approval, [["always", "Always"], ["risky", "When risk is medium or high"], ["never", "Never"]], (value) => setPolicy({ policy: { plan_approval: value } }))),
            h("div", { class: "field" }, h("label", {}, "Merging without you"),
              select(status.policy.auto_merge, [["low", "Low-risk patches the agent recommends"], ["off", "Never: I review every patch"]], (value) => setPolicy({ policy: { auto_merge: value } }))),
            h("div", { class: "field" }, h("label", {}, "Largest patch merged without you (changed lines)"),
              select(status.policy.auto_merge_max_lines, [50, 100, 200, 400, 800].map((n) => [String(n), String(n)]), (value) => setPolicy({ policy: { auto_merge_max_lines: Number(value) } }))),
            h("div", { class: "field" }, h("label", {}, "Audit findings"),
              select(status.policy.proposals, [["manual", "Wait for me to accept each one"], ["auto", "Queue critical and high automatically"]], (value) => setPolicy({ policy: { proposals: value } }))),
            h("div", { class: "field" }, h("label", {}, "Hold agent work when Claude usage is above"),
              select(status.policy.usage_gate ? status.policy.usage_threshold : "off", [["off", "Never hold"], ...[70, 80, 90, 95].map((n) => [String(n), `${n}%`])],
                (value) => setPolicy({ policy: value === "off" ? { usage_gate: false } : { usage_gate: true, usage_threshold: Number(value) } }))),
            h("div", { class: "field" }, h("label", {}, "Agent runs per 24 hours"),
              select(status.policy.max_runs_per_day, [10, 20, 40, 80, 160].map((n) => [String(n), String(n)]), (value) => setPolicy({ policy: { max_runs_per_day: Number(value) } }))),
            h("p", { class: "muted", style: "margin:12px 0 0" }, "A patch merges without you only when every guardrail passes. ", h("a", { href: "#/help" }, "What are the guardrails?")),
          ),
        ),
      ),
    ];
  });
}

function usageLine(usage) {
  if (!usage.enabled) return chip("gate off");
  const last = usage.last;
  if (!last) return "not read yet";
  if (last.session === null) return chip(last.detail || "unknown", "bad");
  return [chip(`session ${last.session}%`, last.ok ? "ok" : "bad"), " ", last.week !== null ? chip(`week ${last.week}%`, last.week > usage.threshold ? "bad" : "") : null,
    h("span", { class: "muted" }, ` read ${ago(last.at)}`)];
}

// Where landed work is, and how it gets to your checkout.
function clonePanel(status) {
  const clone = status.clone;
  const command = `git pull ${clone.path} ${status.base_branch}`;
  return h("section", { class: "panel" }, h("h2", {}, "Landed work"),
    h("p", { class: "muted", style: "margin-top:0" }, `The factory commits to its own clone on ${status.base_branch}, never to your checkout.`),
    clone.ahead
      ? [h("p", {}, chip(`${clone.ahead} commit(s) ahead of your ${status.base_branch}`, "you")),
          h("pre", { class: "out" }, command),
          h("div", { class: "row" },
            h("button", { class: "go small", disabled: clone.busy, onclick: () => attempt(() => api("/clone/pull", {}), "Fast-forwarding your checkout") }, "Pull into my checkout"),
            h("span", { class: "muted" }, "Fast-forward only; refuses if your checkout is not clean."))]
      : h("p", {}, chip("your checkout has everything", "ok")),
    clone.pull && !clone.pull.ok ? h("p", { class: "chip bad" }, `Pull refused: ${clone.pull.error}`) : null,
    clone.needs_sync && !clone.sync_error ? h("p", { class: "muted" }, "Your branch has new commits; the clone will take them before the next merge.") : null);
}

// ---- inbox ------------------------------------------------------------------------

const FILTERS = {
  open: ["Open", (task) => !["done", "rejected", "reverted"].includes(task.state)],
  you: ["Needs you", (task) => ["proposed", "needs_info", "plan_review", "review", "attention"].includes(task.state)],
  done: ["Done", (task) => task.state === "done"],
  rejected: ["Rejected", (task) => task.state === "rejected"],
  all: ["All", () => true],
};

async function inboxView() {
  const [status, { tasks }] = await Promise.all([api("/status"), api("/tasks")]);
  ui.status = status;
  paint([tasks, ui.inboxFilter, status.paused], () => {
    const shown = tasks.filter(FILTERS[ui.inboxFilter][1]);
    const submit = (event) => {
      event.preventDefault();
      const form = event.target;
      attempt(async () => {
        await api("/tasks", { title: form.title.value, body: form.body.value });
        form.reset();
      }, "Task added to the inbox");
    };
    return [
      h("div", { class: "head" }, h("div", {}, h("h1", {}, "Inbox"),
        h("p", {}, "Everything the factory is asked to do: your tasks, files dropped into the drop folder, and findings from scheduled audits."))),
      banners(),
      h("form", { class: "panel", onsubmit: submit },
        h("h2", {}, "New task"),
        h("div", { class: "field" }, h("label", { for: "title" }, "Title"), h("input", { type: "text", id: "title", name: "title", required: true, maxlength: 200, "data-keep": "new-title", placeholder: "Fix the flaky retry test" })),
        h("div", { class: "field" }, h("label", { for: "body" }, "Details"), h("textarea", { id: "body", name: "body", "data-keep": "new-body", placeholder: "What should change, and how will we know it worked?" })),
        h("div", { class: "row", style: "margin-top:12px" }, h("button", { class: "primary", type: "submit" }, "Add to inbox"),
          h("span", { class: "muted" }, "An agent triages it first. The patch is reviewed before it is merged.")),
      ),
      h("section", { class: "panel" },
        h("div", { class: "tabs", role: "tablist" }, Object.entries(FILTERS).map(([key, [label, test]]) =>
          h("button", { role: "tab", "aria-selected": String(ui.inboxFilter === key), onclick: () => { ui.inboxFilter = key; refresh(true); } }, `${label} (${tasks.filter(test).length})`))),
        shown.length ? h("div", { class: "list" }, shown.map(taskItem)) : h("div", { class: "empty" }, "No tasks here."),
      ),
    ];
  });
}

// ---- task ---------------------------------------------------------------------------

function decisionPanel(task) {
  const act = (action, extra = {}, done) => attempt(() => api(`/tasks/${task.id}/action`, { action, ...extra }), done);
  const note = (key, placeholder) => h("textarea", { "data-keep": `${task.id}-${key}`, id: `note-${key}`, placeholder });
  const read = (key) => view.querySelector(`#note-${key}`)?.value ?? "";
  const panel = (title, lead, ...body) => h("section", { class: "panel decision" }, h("h2", {}, title), h("p", {}, lead), body);

  switch (task.state) {
    case "proposed":
      return panel(task.type === "flows" ? "Your call: let an agent adapt the workflows?" : task.external ? "Your call: take this issue?" : "Your call: accept this finding?",
        task.type === "flows"
          ? "The workflows in .jaiph/factory are the defaults. Accept to have an agent adjust them to this repository; it may change only .jaiph/, and its patch comes back to you for review. Dismiss to keep the defaults."
          : task.external
            ? "This was imported from a tracker and its author is not on the connector's trusted list. Accept it to have an agent plan it, or dismiss it."
            : "An audit filed this. Accept it to have an agent plan a fix, or dismiss it so the same finding is not filed again.",
        note("dismiss", "Optional: why it is dismissed"),
        h("div", { class: "row", style: "margin-top:10px" },
          h("button", { class: "go", onclick: () => act("accept", {}, "Accepted") }, "Accept"),
          h("button", { class: "danger", onclick: () => act("dismiss", { text: read("dismiss") }, "Dismissed") }, "Dismiss")));
    case "needs_info":
      return panel("The agent has a question", task.question,
        note("answer", "Your answer"),
        h("div", { class: "row", style: "margin-top:10px" },
          h("button", { class: "go", onclick: () => act("answer", { text: read("answer") }, "Answer sent") }, "Send answer"),
          h("button", { class: "danger", onclick: () => act("reject", {}, "Rejected") }, "Reject task")));
    case "plan_review":
      return panel("Your call: approve this plan?", `Triage rated this ${task.risk} risk. Edit the plan if you want, then approve it; or send it back with feedback.`,
        h("label", { for: "plan-edit" }, "Plan (editable)"),
        h("textarea", { id: "plan-edit", "data-keep": `${task.id}-plan`, style: "min-height:260px", value: task.plan }),
        h("div", { class: "field" }, h("label", { for: "note-revise" }, "Feedback for a new plan"), note("revise", "What should the plan do differently?")),
        h("div", { class: "row", style: "margin-top:10px" },
          h("button", { class: "go", onclick: () => act("approve_plan", { plan: view.querySelector("#plan-edit").value }, "Plan approved") }, "Approve plan"),
          h("button", { onclick: () => act("revise_plan", { text: read("revise") }, "Sent back") }, "Send back with feedback"),
          h("button", { class: "danger", onclick: () => act("reject", { text: read("revise") }, "Rejected") }, "Reject task")));
    case "review": {
      const flows = task.type === "flows";
      const review = task.review ?? {};
      const checkOk = task.patch?.check === "passed" || flows;
      return panel("Your call: merge this patch?",
        flows
          ? "This patch changes the factory's own workflows, so it always comes to you. It is validated (compile, def contract, flow tests) when it lands, and refused if it fails."
          : `Approving commits this exact patch to ${task.base_branch} in the factory's clone. If it has to be replayed on newer code and comes out different, it returns to you.`,
        task.merge?.reasons?.length ? h("div", { class: "bubble" }, h("header", {}, "Why this was not merged automatically"), h("ul", {}, task.merge.reasons.map((reason) => h("li", {}, reason)))) : null,
        review.recommendation ? h("div", { class: "bubble agent" },
          h("header", {}, "Reviewing agent recommends: ", chip(review.recommendation, review.recommendation === "merge" ? "ok" : review.recommendation === "reject" ? "bad" : "you")),
          prose(review.summary), review.notes ? prose(review.notes) : null,
          review.conflicts === "resolved" ? h("p", {}, chip("conflicts were resolved by an agent", "you")) : null) : null,
        note("changes", "Requested changes (required to send it back)"),
        h("div", { class: "row", style: "margin-top:10px" },
          h("button", { class: "go", disabled: !checkOk, title: checkOk ? null : "The check command does not pass on this patch", onclick: () => act("approve", {}, "Approved") }, "Approve and merge"),
          h("button", { onclick: () => act("request_changes", { text: read("changes") }, "Sent back to build") }, "Request changes"),
          h("button", { class: "danger", onclick: () => act("reject", { text: read("changes") }, "Rejected") }, "Reject")));
    }
    case "attention": {
      const stage = { queued: "triage", ready: "the build", built: "review & merge", approved: "landing" }[task.failed_from] ?? "a run";
      return h("section", { class: "panel decision" }, h("h2", {}, `Needs attention: ${stage} did not finish`),
        h("pre", { class: "out" }, task.error),
        task.patch ? h("div", { class: "field" }, h("label", { for: "note-changes" }, "Or send it back to the builder with instructions"), note("changes", "What should the builder do differently?")) : null,
        h("div", { class: "row", style: "margin-top:10px" },
          h("button", { class: "go", onclick: () => act("retry", {}, "Retrying") }, "Retry"),
          task.patch ? h("button", { onclick: () => act("request_changes", { text: read("changes") }, "Sent back to build") }, "Send back to build") : null,
          task.failed_from === "ready" ? h("button", { onclick: () => act("retry", { fresh: true }, "Retrying from a clean base") }, "Retry from a clean base") : null,
          h("button", { class: "danger", onclick: () => act("reject", {}, "Rejected") }, "Reject task")));
    }
    case "done":
      return h("section", { class: "panel" }, h("h2", {}, "Landed"),
        h("p", {}, "Committed as ", h("code", {}, String(task.commit).slice(0, 12)), ` on ${task.base_branch} in the factory's clone`,
          task.merge?.auto ? ", merged without review (low risk, agent recommended it, guardrails passed)." : ", after your approval."),
        h("div", { class: "row" }, h("button", { class: "danger small", onclick: () => act("undo", {}, "Reverting") }, "Undo (revert this commit)"),
          h("span", { class: "muted" }, "Adds a revert commit; history is kept.")));
    case "reverted":
      return h("section", { class: "panel" }, h("h2", {}, "Reverted"),
        h("p", {}, "Landed as ", h("code", {}, String(task.commit).slice(0, 12)), ", then reverted by ", h("code", {}, String(task.reverted_by).slice(0, 12)), "."));
    case "rejected":
      return h("section", { class: "panel" }, h("h2", {}, "Rejected"),
        h("div", { class: "row" }, h("button", { onclick: () => act("reopen", {}, "Reopened") }, "Reopen")));
    default:
      return task.cancellable
        ? h("section", { class: "panel" }, h("div", { class: "row" }, stateChip(task.state), h("span", { class: "muted" }, "An agent is working on this."),
            h("button", { class: "danger small", onclick: () => act("cancel", {}, "Cancel requested") }, "Cancel run")))
        : null;
  }
}

async function taskView(id) {
  const task = await api(`/tasks/${id}`);
  const patch = task.has_patch ? await api(`/tasks/${id}/patch`) : null;
  ui.status = await api("/status");
  paint([task, patch?.length], () => {
    const patchFacts = task.patch;
    return [
      h("div", { class: "head" },
        h("div", {},
          h("div", { class: "row", style: "margin-bottom:6px" }, h("a", { href: "#/inbox", class: "muted" }, "Inbox"), h("span", { class: "muted" }, "/"), h("span", { class: "mono" }, task.id)),
          h("h1", {}, task.title),
          h("div", { class: "row", style: "margin-top:8px" }, stateChip(task.state),
            task.type === "flows" ? chip("workflow edit", "agent") : null,
            task.kind ? chip(task.kind) : null,
            task.risk ? chip(`${task.risk} risk`, task.risk === "high" ? "bad" : task.risk === "medium" ? "you" : "") : null,
            task.severity ? chip(`${task.severity} severity`, SEVERITY_TONE[task.severity]) : null,
            chip(task.source),
            task.external?.url ? h("a", { href: task.external.url, target: "_blank", rel: "noopener noreferrer" }, `${task.external.type} #${task.external.id}`) : null,
            h("span", { class: "muted" }, `created ${ago(task.created_at)}`))),
      ),
      decisionPanel(task),
      h("div", { class: "grid cols-2" },
        h("div", {},
          patchFacts ? h("section", { class: "panel" }, h("h2", {}, "The patch"),
            h("div", { class: "row", style: "margin-bottom:10px" },
              chip(`${patchFacts.files} file(s)`), chip(`+${patchFacts.insertions}`, "ok"), chip(`−${patchFacts.deletions}`, "bad"),
              chip(`check ${patchFacts.check}`, patchFacts.check === "passed" ? "ok" : "you"),
              task.review ? chip(`agent: ${task.review.recommendation}`, task.review.recommendation === "merge" ? "ok" : "you") : chip("not reviewed yet"),
              h("span", { class: "mono muted" }, `on ${String(patchFacts.base_sha).slice(0, 10)}`),
              h("a", { class: "button small", href: `/api/tasks/${task.id}/patch`, download: `${task.id}.patch` }, "Download .patch")),
            task.review && !["review"].includes(task.state) ? prose(task.review.summary) : null,
            patch !== null ? diffView(patch) : null) : null,
          task.plan && task.state !== "plan_review" ? h("section", { class: "panel" }, h("h2", {}, "Plan"), prose(task.plan)) : null,
          h("section", { class: "panel" }, h("h2", {}, "Request"), task.body ? prose(task.body) : h("p", { class: "muted" }, "No details given.")),
        ),
        h("div", {},
          h("section", { class: "panel" }, h("h2", {}, "Conversation"),
            task.thread.map((entry) => h("div", { class: `bubble ${entry.by === "agent" ? "agent" : ""}` }, h("header", {}, `${entry.by} · ${entry.kind} · ${ago(entry.at)}`), prose(entry.text))),
            h("textarea", { id: "note-comment", "data-keep": `${task.id}-comment`, placeholder: "Add a note. Triage reads your notes the next time it plans this task." }),
            h("div", { style: "margin-top:8px" }, h("button", { class: "small", onclick: () => attempt(() => api(`/tasks/${task.id}/action`, { action: "comment", text: view.querySelector("#note-comment").value }).then(() => { view.querySelector("#note-comment").value = ""; }), "Note added") }, "Add note"))),
          h("section", { class: "panel" }, h("h2", {}, "Runs"),
            task.runs.length ? h("div", { class: "list" }, [...task.runs].reverse().map((run) =>
              h("a", { class: "item", href: run.key ? `#/run/${encodeURIComponent(run.key)}` : "#/runs" },
                h("span", { class: "id" }, run.def), h("span", { class: "sub" }, clock(run.started_at)), runChip(run.status))))
              : h("div", { class: "empty" }, "No runs yet.")),
          h("section", { class: "panel" }, h("h2", {}, "History"),
            h("ul", { class: "timeline" }, [...task.history].reverse().map((entry) =>
              h("li", {}, h("time", {}, clock(entry.at)), h("span", {}, h("strong", {}, STATE[entry.to]?.[0] ?? entry.to), ` · ${entry.by}`, entry.note ? ` · ${entry.note}` : ""))))),
        ),
      ),
    ];
  });
}

// ---- schedules -----------------------------------------------------------------------

async function schedulesView() {
  const [status, { schedules }, { connectors }] = await Promise.all([api("/status"), api("/schedules"), api("/connectors")]);
  ui.status = status;
  paint([schedules, connectors, status.paused], () => [
    h("div", { class: "head" }, h("div", {}, h("h1", {}, "Schedules"),
      h("p", {}, "Audits run on a cron clock (server local time). They only read the repository. Each new finding lands in the inbox as a proposal; nothing is fixed until it passes the same gates as any task."))),
    banners(),
    h("section", { class: "panel" },
      schedules.length ? h("table", {},
        h("thead", {}, h("tr", {}, ["Audit", "Cron", "Next", "Last run", "", ""].map((label) => h("th", {}, label)))),
        h("tbody", {}, schedules.map((schedule) => {
          const last = schedule.last;
          const save = (event) => {
            if (event.target.value.trim() === schedule.cron) return;
            attempt(() => api(`/schedules/${schedule.id}`, { cron: event.target.value.trim() }), "Schedule updated");
          };
          return h("tr", {},
            h("td", {}, h("strong", {}, schedule.title), h("div", { class: "mono muted" }, `${schedule.def}(${Object.values(schedule.args).map((value) => JSON.stringify(value)).join(", ")})`)),
            h("td", {}, h("input", { type: "text", class: "mono", style: "width:130px", value: schedule.cron, "data-keep": `cron-${schedule.id}`, "aria-label": `Cron for ${schedule.title}`, onchange: save })),
            h("td", {}, schedule.running ? chip("running", "run", true) : schedule.enabled ? (schedule.next_run_at ? h("span", { title: clock(schedule.next_run_at) }, until(schedule.next_run_at)) : "paused") : h("span", { class: "muted" }, "off")),
            h("td", {}, last
              ? h("div", {}, h("div", { class: "row" }, chip(last.status, RUN_TONE[last.status] ?? "bad"), h("span", {}, `${last.findings} finding(s), ${last.filed} new`), h("span", { class: "muted" }, ago(last.at))),
                  h("div", { class: "muted", style: "max-width:44ch" }, last.summary.slice(0, 220)))
              : h("span", { class: "muted" }, "never")),
            h("td", {}, h("button", { class: "small", onclick: () => attempt(() => api(`/schedules/${schedule.id}`, { enabled: !schedule.enabled }), schedule.enabled ? "Disabled" : "Enabled") }, schedule.enabled ? "Disable" : "Enable")),
            h("td", {}, h("button", { class: "small primary", disabled: schedule.running, onclick: () => attempt(() => api(`/schedules/${schedule.id}/run`, {}), "Audit started") }, "Run now")),
          );
        })))
        : h("div", { class: "empty" }, `No schedules. Add some to ${status.config_file}.`)),
    h("section", { class: "panel" }, h("h2", {}, "Connectors"),
      h("p", { class: "muted", style: "margin-top:0" }, "A connector brings issues in from a tracker and comments on them when their task ends. Issues arrive as proposals unless their author is on the connector's trusted list, and they never merge without you unless the author is trusted."),
      connectors.length ? h("table", {},
        h("thead", {}, h("tr", {}, ["Source", "Selects", "Next", "Last import", "", ""].map((label) => h("th", {}, label)))),
        h("tbody", {}, connectors.map((connector) => {
          const last = connector.last;
          return h("tr", {},
            h("td", {}, h("strong", {}, connector.type), h("div", { class: "mono muted" }, connector.project || "no project set")),
            h("td", {}, connector.label ? ["open issues labelled ", h("code", {}, connector.label)] : "every open issue",
              h("div", { class: "muted" }, connector.trusted_authors.length ? `trusted: ${connector.trusted_authors.join(", ")}` : "no trusted authors", connector.write_back ? " · comments back" : "")),
            h("td", {}, connector.running ? chip("importing", "run", true) : connector.enabled ? (connector.next_run_at ? h("span", { title: clock(connector.next_run_at) }, until(connector.next_run_at)) : "paused") : h("span", { class: "muted" }, "off")),
            h("td", {}, last
              ? h("div", {}, h("div", { class: "row" }, chip(last.status, RUN_TONE[last.status] ?? "bad"), h("span", {}, `${last.found} issue(s), ${last.filed} new`), h("span", { class: "muted" }, ago(last.at))),
                  last.error ? h("div", { class: "muted", style: "max-width:44ch" }, last.error.slice(0, 220)) : null)
              : h("span", { class: "muted" }, "never")),
            h("td", {}, h("button", { class: "small", onclick: () => attempt(() => api(`/connectors/${connector.id}`, { enabled: !connector.enabled }), connector.enabled ? "Disabled" : "Enabled") }, connector.enabled ? "Disable" : "Enable")),
            h("td", {}, h("button", { class: "small primary", disabled: connector.running || !connector.project, onclick: () => attempt(() => api(`/connectors/${connector.id}/run`, {}), "Import started") }, "Import now")));
        })))
        : h("div", { class: "empty" }, "No connectors. Add one to factory.json, for example: ", h("code", {}, '"connectors": [{ "id": "issues", "type": "github", "label": "factory" }]'))),
  ]);
}

// ---- runs -------------------------------------------------------------------------------

async function runsView() {
  const [status, list] = await Promise.all([api("/status"), api("/runs?limit=100")]);
  ui.status = status;
  paint(list, () => [
    h("div", { class: "head" }, h("div", {}, h("h1", {}, "Runs"),
      h("p", {}, `Every run in the runs directory, newest first: ${list.total} on disk. This reads Jaiph's durable journal, so runs started from the command line show up too.`))),
    h("section", { class: "panel" },
      list.runs.length ? h("table", {},
        h("thead", {}, h("tr", {}, ["Started", "Def", "Source", "Status", "Steps", "Took"].map((label) => h("th", {}, label)))),
        h("tbody", {}, list.runs.map((run) =>
          h("tr", { class: "link", onclick: () => (location.hash = `#/run/${encodeURIComponent(run.key)}`) },
            h("td", {}, h("a", { href: `#/run/${encodeURIComponent(run.key)}` }, clock(run.started_at))),
            h("td", { class: "mono" }, run.def), h("td", { class: "mono muted" }, run.source), h("td", {}, runChip(run.status)),
            h("td", {}, `${run.steps}${run.failed_steps ? ` (${run.failed_steps} failed)` : ""}${run.prompts ? ` · ${run.prompts} prompt(s)` : ""}`),
            h("td", {}, run.ended_at ? span(run.started_at, run.ended_at) : "")))))
        : h("div", { class: "empty" }, "No runs yet.")),
  ]);
}

// ---- mermaid graphs with run status painted on --------------------------------------------

let mermaidReady = null;
function loadMermaid() {
  mermaidReady ??= new Promise((resolve, reject) => {
    const load = (src, fallback) => {
      const script = h("script", { src });
      script.onload = () => {
        window.mermaid.initialize({ startOnLoad: false, theme: "default", securityLevel: "strict", flowchart: { useMaxWidth: false } });
        resolve(window.mermaid);
      };
      script.onerror = () => (fallback ? load(fallback, null) : reject(new Error("could not load the graph renderer")));
      document.head.append(script);
    };
    load("/vendor/mermaid.min.js", MERMAID_CDN);
  });
  return mermaidReady;
}

// Matches graph nodes to run steps by kind and name, then appends Mermaid
// class statements. Names are compared by their last segment because the
// graph qualifies them with import aliases and the journal may not.
function paintGraph(source, steps) {
  if (!steps?.length) return source;
  const rank = { ok: 1, run: 2, bad: 3 };
  const seen = new Map();
  for (const step of steps) {
    const key = `${step.kind}:${step.name.split(".").pop()}`;
    const tone = step.status === null ? "run" : step.status === 0 ? "ok" : "bad";
    if ((rank[tone] ?? 0) > (rank[seen.get(key)] ?? 0)) seen.set(key, tone);
  }
  const marks = { ok: [], run: [], bad: [] };
  for (const line of source.split("\n")) {
    const node = /^\s*(n\d+)[[({]/.exec(line);
    const call = /<b>(def|script)<\/b> ([\w.]+)\(/.exec(line);
    if (node && call) {
      const tone = seen.get(`${call[1]}:${call[2].split(".").pop()}`);
      if (tone) marks[tone].push(node[1]);
    }
  }
  const extra = [
    "  classDef stOk stroke:#2c7a4b,stroke-width:3px",
    "  classDef stRun stroke:#2557c4,stroke-width:4px,stroke-dasharray:6 3",
    "  classDef stBad stroke:#b42318,stroke-width:4px,fill:#fde2e0",
    marks.ok.length ? `  class ${marks.ok.join(",")} stOk` : "",
    marks.run.length ? `  class ${marks.run.join(",")} stRun` : "",
    marks.bad.length ? `  class ${marks.bad.join(",")} stBad` : "",
  ];
  return `${source.trimEnd()}\n${extra.filter(Boolean).join("\n")}\n`;
}

let graphSerial = 0;
async function drawGraph(holder, query, steps) {
  try {
    const [{ mermaid: source, depth }, mermaid] = await Promise.all([api(`/graph?${new URLSearchParams(query)}`), loadMermaid()]);
    // An older jaiph draws the whole graph and has no depth option.
    if (depth === false) for (const control of view.querySelectorAll(".depth-control")) control.hidden = true;
    graphSerial += 1;
    const { svg } = await mermaid.render(`graph-${graphSerial}`, paintGraph(source, steps));
    holder.innerHTML = svg; // Mermaid output in strict mode; the source is our own .jh files.
    applyZoom(holder);
  } catch (error) {
    holder.replaceChildren(h("div", { class: "empty" }, error.message));
  }
}

// Graphs open at their natural size, or fitted to the panel when they are
// wider than it. The zoom buttons scale from there.
function applyZoom(holder) {
  const svg = holder.querySelector("svg");
  if (!svg) return;
  const natural = svg.viewBox.baseVal.width || svg.getBoundingClientRect().width;
  const room = holder.clientWidth - 26;
  svg.removeAttribute("height");
  svg.removeAttribute("style");
  svg.setAttribute("width", Math.round(Math.min(natural, room) * ui.zoom));
}

function zoomButtons() {
  const step = (factor) => () => {
    ui.zoom = factor === 0 ? 1 : Math.min(8, Math.max(0.4, ui.zoom * factor));
    for (const holder of view.querySelectorAll(".graph")) applyZoom(holder);
  };
  return h("span", { class: "zoom" },
    h("button", { class: "small", "aria-label": "Zoom out", onclick: step(1 / 1.35) }, "−"),
    h("button", { class: "small", "aria-label": "Zoom in", onclick: step(1.35) }, "+"),
    h("button", { class: "small", onclick: step(0) }, "Fit"));
}

function graphLegend(withStatus) {
  const swatch = (fill, stroke, label) => h("span", {}, h("i", { style: `background:${fill};border-color:${stroke}` }), label);
  return h("div", { class: "legend" },
    swatch("#dce7fb", "#3563c9", "def"), swatch("#e2f1e7", "#3a8657", "script"), swatch("#eee2fd", "#7646d6", "prompt (agent)"),
    withStatus ? [swatch("transparent", "#2c7a4b", "ran"), swatch("transparent", "#2557c4", "running"), swatch("#fde2e0", "#b42318", "failed")] : null);
}

// ---- run detail --------------------------------------------------------------------------------

async function runView(key) {
  const run = await api(`/runs/${encodeURIComponent(key)}`);
  ui.status = await api("/status");
  if (ui.step && !run.steps.some((step) => step.seq === ui.step)) ui.step = null;
  const selected = run.steps.find((step) => step.seq === ui.step) ?? null;
  const output = selected && selected.kind !== "def"
    ? await Promise.all(["out", "err"].map((stream) => api(`/runs/${encodeURIComponent(key)}/steps/${selected.seq}/${stream}`).catch(() => null)))
    : null;

  paint([run, ui.runTab, ui.step, output?.map((part) => part?.size)], () => {
    const tab = (name, label) => h("button", { role: "tab", "aria-selected": String(ui.runTab === name), onclick: () => { ui.runTab = name; refresh(true); } }, label);
    const stepRow = (step) => {
      const tone = step.status === null ? (run.status === "running" ? "run" : "bad") : step.status === 0 ? "ok" : "bad";
      const mark = { ok: "✓", bad: "✗", run: "●" }[tone];
      const args = step.kind === "prompt" ? [step.backend, step.model].filter(Boolean).join(" ") : step.params.map(([, value]) => String(value).replace(/\s+/g, " ").slice(0, 28)).join(", ");
      return h("button", { class: "step", style: `padding-left:${8 + step.depth * 16}px`, "aria-pressed": String(ui.step === step.seq), onclick: () => { ui.step = step.seq; refresh(true); } },
        h("span", { class: `mark ${tone}` }, mark), h("span", { class: `kind ${step.kind}` }, step.kind),
        h("span", { class: "name" }, step.name, args ? h("span", { class: "args" }, ` (${args})`) : null),
        h("span", { class: "took" }, took(step.elapsed_ms)));
    };
    const body = () => {
      if (ui.runTab === "graph") {
        const holder = h("div", { class: "graph" }, "Drawing…");
        if (run.graphable) drawGraph(holder, { source: run.source, def: run.def, depth: "3" }, run.steps);
        else holder.replaceChildren(h("div", { class: "empty" }, `The source file ${run.source} is not available to graph.`));
        return h("section", { class: "panel" }, h("div", { class: "row", style: "justify-content:space-between" }, graphLegend(true), zoomButtons()), holder);
      }
      if (ui.runTab === "artifacts") {
        return h("section", { class: "panel" }, run.artifacts.length
          ? h("table", {}, h("tbody", {}, run.artifacts.map((artifact) => h("tr", {},
              h("td", { class: "mono" }, h("a", { href: `/api/runs/${encodeURIComponent(key)}/artifacts/${artifact.path.split("/").map(encodeURIComponent).join("/")}`, download: true }, artifact.path)),
              h("td", { class: "muted", style: "text-align:right" }, `${artifact.size.toLocaleString()} bytes`)))))
          : h("div", { class: "empty" }, "This run published no artifacts."));
      }
      if (ui.runTab === "log") {
        return h("section", { class: "panel" }, run.timeline.length
          ? h("ul", { class: "timeline" }, run.timeline.map((entry) => h("li", {}, h("time", {}, new Date(entry.at).toLocaleTimeString()),
              h("span", { class: "mono", style: entry.type === "LOGERR" ? "color:var(--bad)" : entry.type === "LOGWARN" ? "color:var(--you)" : "" }, entry.message))))
          : h("div", { class: "empty" }, "This run logged nothing."));
      }
      return h("div", { class: "split" },
        h("section", { class: "panel steps" }, run.steps.map(stepRow)),
        h("section", { class: "panel sticky" }, selected
          ? [h("h2", {}, `${selected.kind} ${selected.name}`),
              selected.preview ? [h("label", {}, "Prompt (start)"), h("pre", { class: "out" }, selected.preview)] : null,
              selected.params.length ? h("dl", { class: "facts", style: "margin-bottom:10px" }, selected.params.map(([name, value]) => [h("dt", { class: "mono" }, name), h("dd", { class: "mono" }, String(value).slice(0, 600))])) : null,
              output ? [
                h("label", {}, "stdout"), h("pre", { class: "out" }, output[0]?.text || "(empty)"),
                output[1]?.text ? [h("label", { style: "margin-top:10px" }, "stderr"), h("pre", { class: "out" }, output[1].text)] : null,
              ] : h("p", { class: "muted" }, "A def has no output of its own. Select one of its steps.")]
          : h("div", { class: "empty" }, "Select a step to read its output.")));
    };
    return [
      h("div", { class: "head" },
        h("div", {},
          h("div", { class: "row", style: "margin-bottom:6px" }, h("a", { href: "#/runs", class: "muted" }, "Runs"), h("span", { class: "muted" }, "/"), h("span", { class: "mono" }, key.replace("~", " / "))),
          h("h1", {}, h("span", { class: "mono" }, run.def), h("span", { class: "muted" }, ` in ${run.source}`)),
          h("div", { class: "row", style: "margin-top:8px" }, runChip(run.status), h("span", { class: "muted" }, `started ${clock(run.started_at)}`),
            run.ended_at ? h("span", { class: "muted" }, `took ${span(run.started_at, run.ended_at)}`) : null,
            h("span", { class: "mono muted" }, run.run_id))),
        run.cancellable ? h("button", { class: "danger", onclick: () => attempt(() => api(`/runs/${encodeURIComponent(key)}/cancel`, {}), "Cancel requested") }, "Cancel run") : null),
      h("div", { class: "tabs", role: "tablist" }, tab("steps", `Steps (${run.steps.length})`), tab("graph", "Graph"), tab("log", `Log (${run.timeline.length})`), tab("artifacts", `Artifacts (${run.artifacts.length})`)),
      body(),
    ];
  });
}

// ---- flows: browse and edit .jaiph ---------------------------------------------------------------

const DEFAULT_FILE = ".jaiph/factory/flows/factory.jh";
const KEYWORDS = new Set(["async", "catch", "channel", "config", "const", "def", "else", "export", "fail", "false", "for", "if", "import", "in",
  "log", "logerr", "logwarn", "match", "prompt", "recover", "return", "returns", "script", "send", "stdin", "true", "use", "as", "test", "mock", "expect_contain", "expect_equal"]);
const TEXT_FENCE = '"""';
const SCRIPT_FENCE = "'''";

// Splits a string token into text and ${interpolation} spans.
function interpolated(text, into) {
  for (const piece of text.split(/(\$\{[^}\n]*\})/)) {
    if (!piece) continue;
    into.append(piece.startsWith("${") ? h("span", { class: "tok-interp" }, piece) : piece);
  }
}

// A small Jaiph highlighter. It tracks the two multi-line constructs:
// triple-double-quote strings and triple-single-quote script bodies (which
// hold another language, so they are shown as one quiet block).
function highlight(source, marks) {
  const root = document.createDocumentFragment();
  let mode = "code";
  source.split("\n").forEach((line, index) => {
    const row = h("span", { class: `ln${marks.has(index + 1) ? " bad" : ""}` });
    let rest = line;
    const put = (cls, text) => {
      if (!text) return;
      if (cls === "tok-string") {
        const node = h("span", { class: cls });
        interpolated(text, node);
        row.append(node);
      } else row.append(cls ? h("span", { class: cls }, text) : text);
    };
    while (rest.length) {
      if (mode !== "code") {
        const fence = mode === "text" ? TEXT_FENCE : SCRIPT_FENCE;
        const cls = mode === "text" ? "tok-string" : "tok-script";
        const end = rest.indexOf(fence);
        if (end === -1) {
          put(cls, rest);
          rest = "";
        } else {
          put(cls, rest.slice(0, end));
          put("tok-fence", fence);
          rest = rest.slice(end + 3);
          mode = "code";
        }
        continue;
      }
      let match;
      if ((match = /^\s+/.exec(rest))) {
        put("", match[0]);
      } else if (rest.startsWith("#")) {
        put("tok-comment", rest);
        break;
      } else if (rest.startsWith(TEXT_FENCE)) {
        match = [TEXT_FENCE];
        put("tok-fence", TEXT_FENCE);
        mode = "text";
      } else if ((match = /^[A-Za-z0-9_]*'''/.exec(rest))) {
        put("tok-fence", match[0]);
        mode = "script";
      } else if ((match = /^"(?:[^"\\]|\\.)*"?/.exec(rest))) {
        put("tok-string", match[0]);
      } else if ((match = /^[A-Za-z0-9_]*'[^']*'/.exec(rest))) {
        put("tok-script", match[0]);
      } else if ((match = /^\/(?:[^/\\]|\\.)+\/(?=\s*(=>|\{|$))/.exec(rest))) {
        put("tok-regex", match[0]);
      } else if ((match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest))) {
        const word = match[0];
        const before = row.textContent.trimEnd();
        if (KEYWORDS.has(word)) put("tok-keyword", word);
        else if (/(^|\s)(def|script)$/.test(before)) put("tok-name", word);
        else if (/^\s*\(/.test(rest.slice(word.length))) put("tok-call", word);
        else put("", word);
      } else {
        match = [rest[0]];
        put("", rest[0]);
      }
      rest = rest.slice(match[0].length);
    }
    row.append("\n");
    root.append(row);
  });
  return root;
}

function plainLines(source, marks) {
  const root = document.createDocumentFragment();
  source.split("\n").forEach((line, index) => root.append(h("span", { class: `ln${marks.has(index + 1) ? " bad" : ""}` }, `${line}\n`)));
  return root;
}

// The editor is a transparent textarea over a highlighted copy of its text.
function editor(file) {
  const jaiph = file.path.endsWith(".jh");
  const gutter = h("pre", { class: "gutter", "aria-hidden": "true" });
  const layer = h("pre", { class: "layer", "aria-hidden": "true" });
  const input = h("textarea", { spellcheck: "false", autocapitalize: "off", autocomplete: "off", wrap: "off", "aria-label": `Contents of ${file.path}` });
  input.value = file.draft;
  const repaint = () => {
    const marks = new Map((file.diagnostics ?? []).filter((item) => item.here).map((item) => [item.line, item.message]));
    const count = file.draft.split("\n").length;
    gutter.replaceChildren(...Array.from({ length: count }, (_, index) =>
      h("span", { class: marks.has(index + 1) ? "bad" : "", title: marks.get(index + 1) ?? null }, `${index + 1}\n`)));
    layer.replaceChildren(jaiph ? highlight(file.draft, marks) : plainLines(file.draft, marks));
  };
  file.repaint = repaint;
  input.addEventListener("input", () => {
    file.draft = input.value;
    repaint();
    file.onChange();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Tab" && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      input.setRangeText("  ", input.selectionStart, input.selectionEnd, "end");
      input.dispatchEvent(new Event("input"));
    } else if (event.key === "s" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      file.onSave();
    }
  });
  repaint();
  return h("div", { class: "editor" }, gutter, h("div", { class: "code" }, layer, input));
}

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
    refresh(true);
  } catch (error) {
    if (error instanceof Unauthorized) showLogin();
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
  rows.push(h("a", { class: "tree-file link", style: "padding-left:8px", href: "#/inbox" }, "factory/state/ → Inbox"));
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
    else refresh(true);
  } catch (error) {
    toast(error.message, true);
  }
}

async function flowsView(arg) {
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

  paint([listing.files.length, listing.head, listing.drift, flow.path, flow.version, flow.tab, flow.def, flow.depth, flow.save, flow.error, flow.prompting, status.clone.busy, status.setup, status.usage.state], () => {
    flow.onChange = () => {
      flow.diagnostics = null;
      renderDiagnostics();
      clearTimeout(flow.timer);
      flow.timer = setTimeout(checkDraft, 500);
    };
    flow.onSave = saveFile;
    const tab = (key, label) => h("button", { role: "tab", "aria-selected": String(flow.tab === key), onclick: () => { flow.tab = key; refresh(true); } }, label);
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
            h("label", { style: "margin:0" }, "Def ", h("select", { onchange: (event) => { flow.def = event.target.value; refresh(true); } }, defs.map((def) => h("option", { value: def.name, selected: def.name === flow.def }, def.name)))),
            h("span", { class: "mono muted" }, `(${chosen?.params ?? ""})`)),
          h("span", { class: "row" },
            h("label", { class: "depth-control", style: "margin:0" }, "Depth ", h("select", { onchange: (event) => { flow.depth = event.target.value; refresh(true); } }, ["1", "2", "3", "all"].map((depth) => h("option", { value: depth, selected: depth === flow.depth }, depth)))),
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
            h("button", { class: "small", onclick: () => { flow.draft = flow.content; flow.version += 1; flow.save = null; flow.diagnostics = null; refresh(true); } }, "Discard changes"),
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
        const task = await api("/files/prompt", { instruction: event.target.instruction.value });
        flow.prompting = false;
        location.hash = `#/task/${task.id}`;
      }, "An agent is editing the workflows");
    } },
      h("h2", {}, "Edit the workflows with a prompt"),
      h("p", { class: "muted", style: "margin-top:0" }, "An agent reads the whole repository but may change only files under .jaiph/. Its patch is refused if it touches anything else, and it always comes to you for review before it lands."),
      h("textarea", { name: "instruction", required: true, "data-keep": "flow-prompt", placeholder: "For example: make the reviewing agent also reject patches that add a TODO comment." }),
      h("div", { class: "row", style: "margin-top:10px" }, h("button", { class: "primary", type: "submit" }, "Start"),
        h("button", { type: "button", onclick: () => { flow.prompting = false; refresh(true); } }, "Cancel"))) : null;

    return [
      h("div", { class: "head" },
        h("div", {}, h("h1", {}, "Flows"),
          h("p", {}, "The factory's work is written in Jaiph and lives in this repository's .jaiph directory. Edit it here; agents doing tasks cannot.")),
        h("button", { class: "primary", onclick: () => { flow.prompting = true; refresh(true); } }, "Edit with a prompt")),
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
            h("span", { id: "file-state" })),
          defs.length ? h("div", { class: "tabs", role: "tablist" }, tab("edit", "Editor"), tab("graph", `Graph (${defs.length} defs)`)) : null,
          body)),
    ];
  });
}

// ---- skills & tools ------------------------------------------------------------------------------

// Every change on this page is a commit made by the validated save path.
// Start it, wait for the run, and say how it ended.
async function commitChange(path, body, done) {
  try {
    const { run_id: runId } = await api(path, body);
    ui.ext.saving = true;
    refresh(true);
    let record = { status: "running" };
    for (let tries = 0; tries < 120 && record.status === "running"; tries += 1) {
      await new Promise((next) => setTimeout(next, 500));
      record = await api(`/files/saves/${runId}`);
    }
    ui.ext.saving = false;
    if (record.status === "succeeded") toast(done);
    else toast(`Not saved: ${String(record.error ?? record.status).split("\n").slice(0, 6).join(" ")}`, true);
    return record.status === "succeeded";
  } catch (error) {
    ui.ext.saving = false;
    if (error instanceof Unauthorized) showLogin();
    else toast(error.message, true);
    return false;
  } finally {
    refresh(true);
  }
}

function stepBoxes(steps, chosen, onchange, disabled) {
  return h("span", { class: "steps" }, steps.map((step) =>
    h("label", { class: "step-box", title: step.detail },
      h("input", { type: "checkbox", checked: chosen.includes(step.id), disabled, onchange: (event) => {
        const next = event.target.checked ? [...chosen, step.id] : chosen.filter((id) => id !== step.id);
        onchange(next);
      } }),
      step.label)));
}

function checkedSteps(form) {
  return [...form.querySelectorAll("input[name=step]:checked")].map((node) => node.value);
}

function stepChoices(steps, preset = []) {
  return h("div", { class: "steps" }, steps.map((step) =>
    h("label", { class: "step-box", title: step.detail }, h("input", { type: "checkbox", name: "step", value: step.id, checked: preset.includes(step.id) }), step.label)));
}

// Turns "KEY=value" lines into an object.
function keyValues(text) {
  const out = {};
  for (const line of String(text).split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

async function extensionsView() {
  const [status, data] = await Promise.all([api("/status"), api("/extensions")]);
  ui.status = status;
  const ext = ui.ext;
  paint([data, ext.form, ext.saving, ext.draft, ext.kind, status.clone.busy], () => {
    const busy = ext.saving || status.clone.busy;
    const open = (form) => () => { ext.form = ext.form === form ? "" : form; ext.draft = null; refresh(true); };

    const skillForm = ext.form === "skill" ? h("form", { class: "panel", onsubmit: (event) => {
      event.preventDefault();
      const form = event.target;
      commitChange("/extensions/skills", { name: form.name.value.trim(), description: form.description.value, body: form.body.value, stages: checkedSteps(form) }, "Skill added")
        .then((ok) => { if (ok) { ext.form = ""; refresh(true); } });
    } },
      h("h2", {}, "New skill"),
      h("div", { class: "field" }, h("label", { for: "skill-name" }, "Name"), h("input", { type: "text", id: "skill-name", name: "name", required: true, pattern: "[a-z0-9][a-z0-9_-]*", "data-keep": "skill-name", placeholder: "release-notes" })),
      h("div", { class: "field" }, h("label", { for: "skill-description" }, "When should an agent use it? (one line; this is what the agent sees first)"),
        h("input", { type: "text", id: "skill-description", name: "description", required: true, "data-keep": "skill-description", placeholder: "Use when a change is user-visible and needs a changelog entry." })),
      h("div", { class: "field" }, h("label", { for: "skill-body" }, "Instructions (Markdown)"),
        h("textarea", { id: "skill-body", name: "body", required: true, style: "min-height:180px", "data-keep": "skill-body", placeholder: "# Release notes\n\n1. Add one line under \"Unreleased\" in CHANGELOG.md …" })),
      h("div", { class: "field" }, h("label", {}, "Steps that get this skill"), stepChoices(data.steps, ["build"])),
      h("div", { class: "row", style: "margin-top:12px" }, h("button", { class: "primary", type: "submit", disabled: busy }, "Add skill"), h("button", { type: "button", onclick: open("skill") }, "Cancel"))) : null;

    const importForm = ext.form === "import" ? h("section", { class: "panel" },
      h("h2", {}, "Import a skill from GitHub"),
      h("p", { class: "muted", style: "margin-top:0" }, "A skill is instructions your agents will follow. Read what you import: it is fetched for you to review and nothing is added until you confirm."),
      h("form", { class: "row", onsubmit: (event) => {
        event.preventDefault();
        const form = event.target;
        attempt(async () => {
          ext.draft = await api("/extensions/skills/fetch", { source: form.source.value.trim(), path: form.path.value.trim(), ref: form.ref.value.trim() });
        });
      } },
        h("input", { type: "text", name: "source", required: true, "data-keep": "import-source", placeholder: "owner/repo", "aria-label": "Repository", style: "flex:1;min-width:140px" }),
        h("input", { type: "text", name: "path", "data-keep": "import-path", placeholder: "skills/my-skill", "aria-label": "Folder in the repository", style: "flex:1;min-width:140px" }),
        h("input", { type: "text", name: "ref", "data-keep": "import-ref", placeholder: "branch or tag (optional)", "aria-label": "Branch or tag", style: "width:190px" }),
        h("button", { type: "submit" }, "Fetch for review"), h("button", { type: "button", onclick: open("import") }, "Cancel")),
      ext.draft ? h("form", { style: "margin-top:14px", onsubmit: (event) => {
        event.preventDefault();
        const form = event.target;
        commitChange("/extensions/skills/install", { name: form.name.value.trim(), files: ext.draft.files, source: ext.draft.source, stages: checkedSteps(form) }, "Skill added")
          .then((ok) => { if (ok) { ext.form = ""; ext.draft = null; refresh(true); } });
      } },
        h("p", {}, h("strong", {}, ext.draft.source), ` · ${ext.draft.files.length} file(s)`, ext.draft.description ? ` · ${ext.draft.description}` : ""),
        ext.draft.files.map((file) => h("details", { class: "diff-file", open: file.path === "SKILL.md" }, h("summary", {}, file.path), h("pre", { class: "out", style: "margin:0;max-height:320px" }, file.content))),
        h("div", { class: "field" }, h("label", { for: "import-name" }, "Name in this repository"), h("input", { type: "text", id: "import-name", name: "name", required: true, pattern: "[a-z0-9][a-z0-9_-]*", value: ext.draft.name })),
        h("div", { class: "field" }, h("label", {}, "Steps that get this skill"), stepChoices(data.steps, [])),
        h("div", { class: "row", style: "margin-top:12px" }, h("button", { class: "primary", type: "submit", disabled: busy }, "I have read it: add this skill"))) : null) : null;

    const serverForm = ext.form === "server" ? h("form", { class: "panel", onsubmit: (event) => {
      event.preventDefault();
      const form = event.target;
      const stdio = ext.kind === "stdio";
      const [command, ...args] = stdio ? form.command.value.trim().split(/\s+/) : [];
      commitChange("/extensions/servers", stdio
        ? { name: form.name.value.trim(), type: "stdio", command, args, env: keyValues(form.pairs.value), stages: checkedSteps(form), note: form.note.value }
        : { name: form.name.value.trim(), type: "http", url: form.url.value.trim(), headers: keyValues(form.pairs.value), stages: checkedSteps(form), note: form.note.value }, "Tool server saved")
        .then((ok) => { if (ok) { ext.form = ""; refresh(true); } });
    } },
      h("h2", {}, "Add an MCP server"),
      h("div", { class: "field" }, h("label", { for: "server-name" }, "Name"), h("input", { type: "text", id: "server-name", name: "name", required: true, pattern: "[a-z0-9][a-z0-9_-]*", "data-keep": "server-name", placeholder: "docs" })),
      h("div", { class: "field" }, h("label", {}, "How it is reached"),
        h("select", { onchange: (event) => { ext.kind = event.target.value; refresh(true); } },
          h("option", { value: "http", selected: ext.kind !== "stdio" }, "A URL (remote server)"),
          h("option", { value: "stdio", selected: ext.kind === "stdio" }, "A command (runs next to the agent)"))),
      ext.kind === "stdio"
        ? h("div", { class: "field" }, h("label", { for: "server-command" }, "Command"), h("input", { type: "text", class: "mono", id: "server-command", name: "command", required: true, "data-keep": "server-command", placeholder: "npx -y @modelcontextprotocol/server-everything" }),
            data.isolation === "docker" ? h("p", { class: "muted", style: "margin:6px 0 0" }, "With Docker isolation the command runs inside the agent container, so it must exist in the worker image. A URL needs nothing installed.") : null)
        : h("div", { class: "field" }, h("label", { for: "server-url" }, "URL"), h("input", { type: "text", class: "mono", id: "server-url", name: "url", required: true, "data-keep": "server-url", placeholder: "https://mcp.example.com/mcp" })),
      h("div", { class: "field" }, h("label", { for: "server-pairs" }, ext.kind === "stdio" ? "Environment (NAME=value, one per line)" : "Headers (Name=value, one per line)"),
        h("textarea", { class: "mono", id: "server-pairs", name: "pairs", "data-keep": "server-pairs", style: "min-height:70px", placeholder: ext.kind === "stdio" ? "API_TOKEN=${DOCS_TOKEN}" : "Authorization=Bearer ${DOCS_TOKEN}" }),
        h("p", { class: "muted", style: "margin:6px 0 0" }, "This file is committed. Never paste a secret: write ${NAME} and set NAME in the environment the factory is started with.")),
      h("div", { class: "field" }, h("label", { for: "server-note" }, "Note (optional)"), h("input", { type: "text", id: "server-note", name: "note", "data-keep": "server-note", placeholder: "Read-only access to the product docs" })),
      h("div", { class: "field" }, h("label", {}, "Steps that may use it"), stepChoices(data.steps, ["triage"])),
      h("div", { class: "row", style: "margin-top:12px" }, h("button", { class: "primary", type: "submit", disabled: busy }, "Add server"), h("button", { type: "button", onclick: open("server") }, "Cancel"))) : null;

    return [
      h("div", { class: "head" }, h("div", {}, h("h1", {}, "Skills & tools"),
        h("p", {}, "What you give the agents beyond the workflows. Each skill and each tool is assigned to the steps that may use it; a step gets nothing else. Agents doing tasks cannot change this page."))),
      banners(),
      ext.saving ? h("div", { class: "banner" }, "Validating and committing…") : null,
      h("section", { class: "panel" },
        h("div", { class: "row", style: "justify-content:space-between;margin-bottom:10px" }, h("h2", { style: "margin:0" }, `Skills (${data.skills.length})`),
          h("span", { class: "row" }, h("button", { class: "small", onclick: open("import") }, "Import from GitHub"), h("button", { class: "small primary", onclick: open("skill") }, "New skill"))),
        h("p", { class: "muted", style: "margin-top:0" }, "A skill is a folder of instructions (SKILL.md) and supporting files in .jaiph/factory/skills. A step's agents are told which skills they have and read one when it applies."),
        data.skills.length ? h("table", {},
          h("thead", {}, h("tr", {}, ["Skill", "Used in", ""].map((label) => h("th", {}, label)))),
          h("tbody", {}, data.skills.map((skill) => h("tr", {},
            h("td", {}, h("a", { href: `#/flows/${skill.path}` }, h("strong", {}, skill.name)), h("span", { class: "muted" }, ` · ${skill.files} file(s)`),
              h("div", { class: "muted", style: "max-width:60ch" }, skill.description || "No description: agents will not know when to use it.")),
            h("td", {}, stepBoxes(data.steps, skill.stages, (stages) => commitChange(`/extensions/skills/${skill.name}/stages`, { stages }, "Steps updated"), busy)),
            h("td", {}, h("button", { class: "small danger", disabled: busy, onclick: () => { if (confirm(`Remove the ${skill.name} skill and its files?`)) commitChange(`/extensions/skills/${skill.name}/remove`, {}, "Skill removed"); } }, "Remove"))))))
          : h("div", { class: "empty" }, "No skills yet.")),
      skillForm,
      importForm,
      h("section", { class: "panel" },
        h("div", { class: "row", style: "justify-content:space-between;margin-bottom:10px" }, h("h2", { style: "margin:0" }, `Tools: MCP servers (${data.servers.length})`),
          h("button", { class: "small primary", onclick: open("server") }, "Add server")),
        h("p", { class: "muted", style: "margin-top:0" }, "An MCP server gives agents tools: look something up, read a tracker, query a system. ",
          h("strong", {}, "A tool that can write somewhere acts outside the factory's gates"), ": nothing reviews what an agent does with it. Prefer read-only servers, and give the review step none unless it needs one."),
        data.servers.length ? h("table", {},
          h("thead", {}, h("tr", {}, ["Server", "Used in", ""].map((label) => h("th", {}, label)))),
          h("tbody", {}, data.servers.map((server) => h("tr", {},
            h("td", {}, h("strong", {}, server.name), " ", chip(server.type), server.problem ? [" ", chip("not loaded", "bad")] : null,
              h("div", { class: "mono muted", style: "max-width:60ch;overflow-wrap:anywhere" }, server.type === "stdio" ? [server.command, ...(server.args ?? [])].join(" ") : server.url),
              server.note ? h("div", { class: "muted" }, server.note) : null,
              server.problem ? h("div", { class: "chip bad", style: "margin-top:4px;white-space:normal" }, server.problem) : null),
            h("td", {}, stepBoxes(data.steps, server.stages, (stages) => commitChange(`/extensions/servers/${server.name}/stages`, { stages }, "Steps updated"), busy || !server.type)),
            h("td", {}, h("button", { class: "small danger", disabled: busy, onclick: () => { if (confirm(`Remove the ${server.name} server?`)) commitChange(`/extensions/servers/${server.name}/remove`, {}, "Server removed"); } }, "Remove"))))))
          : h("div", { class: "empty" }, "No MCP servers. Agents have only their built-in tools.")),
      serverForm,
    ];
  });
}

// ---- help ------------------------------------------------------------------------------------------

async function helpView() {
  const status = await api("/status");
  ui.status = status;
  paint([status.policy, status.isolation, status.base_branch, status.clone.path], () => {
    const policy = status.policy;
    const tick = "`";
    const section = (title, text) => h("section", { class: "panel" }, h("h2", {}, title), prose(text));
    const extra = policy.sensitive_paths.length ? `, and your own list: ${policy.sensitive_paths.map((path) => tick + path + tick).join(", ")}` : "";
    return [
      h("div", { class: "head" }, h("div", {}, h("h1", {}, "Help"), h("p", {}, "How this factory decides things, in the order you will meet them."))),
      section("The patch is the product", [
        "Every build happens in a throwaway clone and leaves one git patch. Nothing an agent writes reaches the repository directly.",
        "",
        "- **Build** writes the patch and runs the check command on it.",
        "- **Review & merge** replays the patch on the newest commit, resolves conflicts, reruns the check, and a second agent recommends merge, reject, or unsure. This step handles one task at a time.",
        "- **Land** is a script with no agent. It commits the reviewed patch to the factory's clone.",
        "",
        "You can download any task's patch from its page.",
      ].join("\n")),
      section("When a patch merges without you", [
        "A patch is merged with no human only when **all** of these hold. None of them is decided by an agent except the recommendation, which can only say no.",
        "",
        `- Merging without you is on (currently: **${policy.auto_merge === "low" ? "on for low-risk patches" : "off"}**).`,
        "- Triage rated the task **low** risk.",
        "- The reviewing agent recommends **merge**.",
        "- The check command **passes** on the patch replayed on the newest commit. The factory does not build or merge without a check command.",
        `- The patch changes at most **${policy.auto_merge_max_lines}** lines.`,
        `- It touches no sensitive path: CI configuration, Dockerfiles, dependency manifests and lockfiles, ${tick}.env${tick} files, anything under ${tick}.jaiph/${tick}${extra}.`,
        "",
        `Anything else waits for you, with the reasons listed on the task. Add your own path prefixes under ${tick}policy.sensitive_paths${tick} in ${tick}.jaiph/factory/factory.json${tick}.`,
        "",
        "What you approve is the exact change. If the patch has to be replayed on newer code and its content changes, it comes back to you. A landed task has an **Undo** button that adds a revert commit.",
      ].join("\n")),
      section("Where the work lands", [
        `The factory never writes to the checkout you work in. It keeps its own clone and commits there on ${tick}${status.base_branch}${tick}:`,
        "",
        "```",
        status.clone.path,
        "```",
        "",
        `Get the commits with ${tick}git pull <that path> ${status.base_branch}${tick}, or the **Pull into my checkout** button on the Floor page (fast-forward only, and only when your checkout is clean). The clone takes your new commits by itself before each merge. If both sides changed the same lines, merging stops and the Floor page tells you.`,
      ].join("\n")),
      section("Workflows live in your repository", [
        `${tick}jaiph-factory init${tick} copied the default workflows into ${tick}.jaiph/factory/flows${tick}. This repository owns them, and each repository can change them. On its first start the factory proposes a task that adapts them to the repository.`,
        "",
        `- **Agents doing tasks cannot change them.** A task patch that touches ${tick}.jaiph/${tick} is refused.`,
        `- **You can**, on the Flows page: by hand, or with a prompt. A prompted edit may read the whole repository and change only ${tick}.jaiph/${tick}, and it always needs your approval.`,
        `- **An edit goes live only if it is valid:** the files compile, ${tick}factory.jh${tick} still has every def the factory calls with the same parameters, and the flow tests pass. Otherwise it is refused and the running version stays.`,
        "",
        "**Upgrading the factory does not change your copies.** When a newer factory ships a changed workflow file, the Flows page says so and lets you load the shipped version into the editor to review and save. Nothing is overwritten for you.",
      ].join("\n")),
      section("Skills and tools", [
        `On the **Skills & tools** page you give agents more than the workflows: skills (folders of instructions in ${tick}.jaiph/factory/skills${tick}) and tools (MCP servers in ${tick}.jaiph/factory/mcp.json${tick}). Each is assigned to steps, and a step gets only what it was assigned.`,
        "",
        "- A step's agents are told which skills they have and read one when it applies.",
        "- A step's agents load exactly the MCP servers assigned to it, and no others.",
        `- Secrets never go in the file. Write ${tick}\${NAME}${tick} and set NAME in the environment the factory starts with; a server whose variable is missing is not loaded, and the page says so.`,
        "- Every change on that page is a validated commit, like a workflow edit. Agents doing tasks cannot make one.",
        "",
        "**A tool that can write somewhere acts outside the gates.** The factory reviews patches; it cannot review what an agent does through a tool. Prefer read-only servers.",
      ].join("\n")),
      section("Isolation", status.isolation === "docker"
        ? "This factory runs with **Docker isolation**. Agents run in a container that sees the repository **read-only**, can write only to a scratch directory and the run journal, and holds the Claude credential. The scripts that commit run outside it, without that credential. The container has outbound network access: agents need the model API, and check commands usually need a package registry."
        : `This factory runs **on the host**: agents run as you, with your permissions. The rules above (patches only, no changes to ${tick}.jaiph/${tick}) are still enforced on every patch, but nothing stops an agent process from touching other files on this machine. Start with ${tick}--isolation docker${tick} to run agents in a container that sees the repository read-only.`),
      section("Claude usage",
        `Before starting agent work the factory reads your Claude usage. Above **${policy.usage_threshold}%** of the session or the week it holds the line: runs in flight finish, nothing new starts, and it checks again every ten minutes. A run that stops on a usage limit goes back in line instead of failing.${policy.usage_gate ? "" : " **The gate is currently off.**"}`),
    ];
  });
}

// ---- login, routing, refresh ------------------------------------------------------------------------

function showLogin() {
  lastSignature = "";
  view.replaceChildren(h("form", { class: "panel login", onsubmit: async (event) => {
    event.preventDefault();
    try {
      await api("/login", { token: event.target.token.value });
      refresh(true);
    } catch (error) {
      toast(error instanceof Unauthorized ? "Wrong token" : error.message, true);
    }
  } },
    h("h2", {}, "Factory token"),
    h("p", { class: "muted" }, "This factory requires the token it was started with (FACTORY_TOKEN)."),
    h("input", { type: "password", name: "token", autocomplete: "current-password", required: true, "aria-label": "Factory token" }),
    h("div", { style: "margin-top:12px" }, h("button", { class: "primary", type: "submit" }, "Unlock"))));
}

const VIEWS = { floor: floorView, inbox: inboxView, task: taskView, schedules: schedulesView, runs: runsView, run: runView, flows: flowsView, extensions: extensionsView, help: helpView };
let refreshing = false;

async function refresh(force = false) {
  if (refreshing && !force) return;
  refreshing = true;
  const { name, arg } = route();
  const here = `${name}/${arg}`;
  if (here !== currentRoute) {
    currentRoute = here;
    lastSignature = "";
    ui.step = null;
    if (name === "run") ui.runTab = "steps";
    window.scrollTo(0, 0);
  }
  if (force) lastSignature = "";
  try {
    await (VIEWS[name] ?? floorView)(arg);
    renderChrome();
  } catch (error) {
    if (error instanceof Unauthorized) showLogin();
    else if (lastSignature === "") view.replaceChildren(h("div", { class: "banner bad" }, error.message));
  } finally {
    refreshing = false;
  }
}

window.addEventListener("hashchange", () => refresh(true));
setInterval(() => {
  if (document.visibilityState === "visible") refresh();
}, 2500);
refresh(true);
