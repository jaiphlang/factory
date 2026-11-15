// Skills and tools: what a human gives the agents beyond the workflows.
//
// A skill is a folder under .jaiph/factory/skills with a SKILL.md. Which
// steps see it is recorded in .jaiph/factory/skills.json; the workflows list
// the assigned skills in that step's prompts.
//
// A tool is an MCP server, declared in .jaiph/factory/mcp.json with the steps
// that may use it. Both files are versioned with the repository and hold no
// secrets: a server definition names its secrets as ${VARIABLE}, and the
// control plane fills them in from its own environment when it writes the
// per-step configuration the agents actually load. Those resolved files live
// under the clone's ignored state directory.
//
// Agents cannot change any of this: it lives under .jaiph, and a task patch
// that touches .jaiph is refused.

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const STEPS = [
  { id: "triage", label: "Triage", detail: "reads the repository and plans" },
  { id: "build", label: "Build", detail: "writes the patch" },
  { id: "merge", label: "Review & merge", detail: "resolves conflicts and reviews" },
  { id: "flows", label: "Workflow edits", detail: "changes .jaiph" },
  { id: "audit", label: "Audits", detail: "scheduled, read-only" },
];
const STEP_IDS = STEPS.map((step) => step.id);
const NAME = /^[a-z0-9][a-z0-9_-]{0,48}$/;
const SKILLS_FILE = ".jaiph/factory/skills.json";
const MCP_FILE = ".jaiph/factory/mcp.json";

export class ExtensionError extends Error {}

function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new ExtensionError(`${file} is not valid JSON: ${error.message}`);
  }
}

function steps(value) {
  const list = Array.isArray(value) ? value : [];
  const unknown = list.filter((step) => !STEP_IDS.includes(step));
  if (unknown.length) throw new ExtensionError(`unknown step: ${unknown.join(", ")}; steps are ${STEP_IDS.join(", ")}`);
  return STEP_IDS.filter((step) => list.includes(step));
}

function frontmatter(text) {
  const out = { name: "", description: "" };
  // The header may follow a leading comment (vendored skills carry one).
  const header = /(?:^|\n)---\n([\s\S]*?)\n---/.exec(text);
  if (!header) return out;
  for (const line of header[1].split("\n")) {
    const at = line.indexOf(":");
    if (at === -1) continue;
    const key = line.slice(0, at).trim();
    if (key in out) out[key] = line.slice(at + 1).trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

function pairs(value, label) {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new ExtensionError(`${label} must be an object of text values`);
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) throw new ExtensionError(`${label} has an invalid name: ${key}`);
    out[key] = String(entry);
  }
  return out;
}

// Checks one MCP server definition and returns it in canonical form.
export function validateServer(name, input) {
  if (!NAME.test(name)) throw new ExtensionError("a server name is lowercase letters, digits, - or _");
  const type = input.type === "stdio" ? "stdio" : input.type === "http" || input.type === "sse" ? input.type : null;
  if (!type) throw new ExtensionError("a server is \"http\" (a URL) or \"stdio\" (a command)");
  const server = { type, stages: steps(input.stages) };
  if (type === "stdio") {
    if (!String(input.command ?? "").trim()) throw new ExtensionError("a stdio server needs a command");
    server.command = String(input.command).trim();
    server.args = (Array.isArray(input.args) ? input.args : []).map(String);
    server.env = pairs(input.env, "env");
  } else {
    let url;
    try {
      url = new URL(String(input.url ?? "").replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, "x"));
    } catch {
      throw new ExtensionError("an http server needs a URL");
    }
    if (!["http:", "https:"].includes(url.protocol)) throw new ExtensionError("the URL must be http or https");
    server.url = String(input.url).trim();
    server.headers = pairs(input.headers, "headers");
  }
  if (input.note) server.note = String(input.note).slice(0, 300);
  return server;
}

export class Extensions {
  constructor(config) {
    this.config = config;
    this.root = join(config.cloneDir, ".jaiph", "factory");
    this.warnings = [];
  }

  // ---- skills -------------------------------------------------------------

  skillAssignments() {
    return readJson(join(this.root, "skills.json"), {}).stages ?? {};
  }

  skills() {
    const dir = join(this.root, "skills");
    if (!existsSync(dir)) return [];
    const assigned = this.skillAssignments();
    const out = [];
    for (const name of readdirSync(dir).sort()) {
      const file = join(dir, name, "SKILL.md");
      if (!existsSync(file)) continue;
      const meta = frontmatter(readFileSync(file, "utf8"));
      let files = 0;
      const count = (path) => {
        for (const entry of readdirSync(path)) {
          if (statSync(join(path, entry)).isDirectory()) count(join(path, entry));
          else files += 1;
        }
      };
      count(join(dir, name));
      out.push({
        name,
        description: meta.description,
        path: `.jaiph/factory/skills/${name}/SKILL.md`,
        files,
        stages: STEP_IDS.filter((step) => (assigned[name] ?? []).includes(step)),
      });
    }
    return out;
  }

  // The files to save so that skill `name` is seen by `stages`.
  assignSkill(name, stages) {
    if (!this.skills().some((skill) => skill.name === name)) throw new ExtensionError(`no such skill: ${name}`);
    return [this.assignmentsFile({ ...this.skillAssignments(), [name]: steps(stages) })];
  }

  assignmentsFile(stages) {
    const kept = Object.fromEntries(Object.entries(stages).filter(([, list]) => list.length).sort());
    return {
      path: SKILLS_FILE,
      content: `${JSON.stringify({ note: "Which steps of the factory see which skill. Edited from the Skills & tools page.", stages: kept }, null, 2)}\n`,
    };
  }

  // The files to save for a new skill written in the UI.
  newSkill({ name, description, body, stages }) {
    if (!NAME.test(String(name ?? ""))) throw new ExtensionError("a skill name is lowercase letters, digits, - or _");
    if (this.skills().some((skill) => skill.name === name)) throw new ExtensionError(`a skill named ${name} already exists; edit it on the Flows page`);
    const summary = String(description ?? "").replace(/\s+/g, " ").trim();
    if (!summary) throw new ExtensionError("say in one line when an agent should use this skill");
    if (!String(body ?? "").trim()) throw new ExtensionError("a skill needs instructions");
    const text = `---\nname: ${name}\ndescription: ${summary.replace(/"/g, "'")}\n---\n\n${String(body).trim()}\n`;
    return [
      { path: `.jaiph/factory/skills/${name}/SKILL.md`, content: text },
      this.assignmentsFile({ ...this.skillAssignments(), [name]: steps(stages) }),
    ];
  }

  // The files to save for a skill fetched from elsewhere and reviewed.
  installSkill({ name, files, stages }) {
    if (!NAME.test(String(name ?? ""))) throw new ExtensionError("a skill name is lowercase letters, digits, - or _");
    if (this.skills().some((skill) => skill.name === name)) throw new ExtensionError(`a skill named ${name} already exists`);
    const list = Array.isArray(files) ? files : [];
    if (!list.some((file) => file.path === "SKILL.md")) throw new ExtensionError("a skill needs a SKILL.md");
    if (list.length > 60) throw new ExtensionError("a skill has at most 60 files");
    const out = list.map((file) => {
      const parts = String(file.path ?? "").split("/");
      if (parts.some((part) => !part || part === "." || part === ".." || part.includes("\\"))) throw new ExtensionError(`invalid file path in the skill: ${file.path}`);
      return { path: `.jaiph/factory/skills/${name}/${parts.join("/")}`, content: String(file.content ?? "") };
    });
    out.push(this.assignmentsFile({ ...this.skillAssignments(), [name]: steps(stages) }));
    return out;
  }

  removeSkill(name) {
    if (!this.skills().some((skill) => skill.name === name)) throw new ExtensionError(`no such skill: ${name}`);
    const assigned = { ...this.skillAssignments() };
    delete assigned[name];
    return { files: [this.assignmentsFile(assigned)], remove: [`.jaiph/factory/skills/${name}`] };
  }

  // Fetches a skill folder from a public or token-readable GitHub repository
  // for a human to read before it is added. Nothing is saved here.
  async fetchGithubSkill({ source, path = "", ref = "" }, token = "") {
    if (!/^[\w.-]+\/[\w.-]+$/.test(String(source ?? ""))) throw new ExtensionError("the source is a GitHub repository: owner/repo");
    const folder = String(path).replace(/^\/+|\/+$/g, "").replace(/\/?SKILL\.md$/i, "");
    if (folder.split("/").includes("..")) throw new ExtensionError("invalid path");
    const base = (this.config.githubApi || "https://api.github.com").replace(/\/+$/, "");
    const headers = { accept: "application/vnd.github+json", "user-agent": "jaiph-factory", ...(token ? { authorization: `Bearer ${token}` } : {}) };
    const files = [];
    const walk = async (dir) => {
      const response = await fetch(`${base}/repos/${source}/contents/${dir}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`, { headers, signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new ExtensionError(`GitHub answered ${response.status} for ${source}/${dir || "(root)"}`);
      const listing = await response.json();
      if (!Array.isArray(listing)) throw new ExtensionError(`${dir || "the path"} is not a folder`);
      for (const entry of listing) {
        if (files.length >= 60) throw new ExtensionError("this folder has more than 60 files; a skill should be smaller");
        if (entry.type === "dir") await walk(entry.path);
        else if (entry.type === "file") {
          if (entry.size > 256 * 1024) continue;
          const blob = await fetch(entry.url, { headers, signal: AbortSignal.timeout(20000) });
          if (!blob.ok) throw new ExtensionError(`GitHub answered ${blob.status} for ${entry.path}`);
          const data = Buffer.from((await blob.json()).content ?? "", "base64");
          if (data.includes(0)) continue;
          files.push({ path: folder ? entry.path.slice(folder.length + 1) : entry.path, content: data.toString("utf8") });
        }
      }
    };
    await walk(folder);
    const skill = files.find((file) => file.path === "SKILL.md");
    if (!skill) throw new ExtensionError(`${source}/${folder || ""} has no SKILL.md`);
    const meta = frontmatter(skill.content);
    const guess = (meta.name || folder.split("/").pop() || source.split("/")[1]).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    return { name: guess, description: meta.description, source: `${source}${folder ? `/${folder}` : ""}${ref ? `@${ref}` : ""}`, files };
  }

  // ---- tools (MCP servers) ---------------------------------------------------

  registry() {
    return readJson(join(this.root, "mcp.json"), {}).servers ?? {};
  }

  registryFile(servers) {
    return {
      path: MCP_FILE,
      content: `${JSON.stringify({
        note: "MCP servers the factory's agents may use, and in which steps. No secrets here: write ${NAME} and set NAME in the factory's environment.",
        servers: Object.fromEntries(Object.entries(servers).sort()),
      }, null, 2)}\n`,
    };
  }

  // Replaces ${NAME} with the control plane's environment. Returns the
  // names that are not set.
  resolve(value, missing) {
    return String(value).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key) => {
      const found = this.config.env[key];
      if (found === undefined || found === "") {
        missing.add(key);
        return "";
      }
      return found;
    });
  }

  servers() {
    const out = [];
    for (const [name, raw] of Object.entries(this.registry())) {
      let server;
      const missing = new Set();
      try {
        server = validateServer(name, raw);
        for (const value of [server.url ?? "", server.command ?? "", ...(server.args ?? []), ...Object.values(server.headers ?? {}), ...Object.values(server.env ?? {})]) {
          this.resolve(value, missing);
        }
      } catch (error) {
        out.push({ name, type: raw?.type ?? "", stages: [], problem: error.message, missing: [] });
        continue;
      }
      out.push({ name, ...server, missing: [...missing].sort(), problem: missing.size ? `not loaded: ${[...missing].sort().join(", ")} ${missing.size === 1 ? "is" : "are"} not set in the factory's environment` : "" });
    }
    return out;
  }

  saveServer(name, input) {
    const server = validateServer(String(name ?? ""), input ?? {});
    return [this.registryFile({ ...this.registry(), [name]: server })];
  }

  removeServer(name) {
    const registry = { ...this.registry() };
    if (!(name in registry)) throw new ExtensionError(`no such server: ${name}`);
    delete registry[name];
    return [this.registryFile(registry)];
  }

  // Writes the configuration each step's agents load. Always writes every
  // step, so a step with no tools gets an empty list and nothing else.
  writeStepConfigs() {
    const dir = join(this.root, "state", "mcp");
    mkdirSync(dir, { recursive: true });
    // Resolved secrets live here: never versioned, whatever .gitignore says.
    writeFileSync(join(this.root, "state", ".gitignore"), "*\n");
    let servers = [];
    try {
      servers = this.servers();
    } catch (error) {
      this.warnings = [error.message];
    }
    this.warnings = servers.filter((server) => server.problem).map((server) => `${server.name}: ${server.problem}`);
    for (const step of STEP_IDS) {
      const mcpServers = {};
      for (const server of servers) {
        if (server.problem || !server.stages.includes(step)) continue;
        const missing = new Set();
        mcpServers[server.name] = server.type === "stdio"
          ? {
              command: this.resolve(server.command, missing),
              args: server.args.map((arg) => this.resolve(arg, missing)),
              env: Object.fromEntries(Object.entries(server.env).map(([key, value]) => [key, this.resolve(value, missing)])),
            }
          : {
              type: server.type,
              url: this.resolve(server.url, missing),
              headers: Object.fromEntries(Object.entries(server.headers).map(([key, value]) => [key, this.resolve(value, missing)])),
            };
      }
      writeFileSync(join(dir, `${step}.json`), `${JSON.stringify({ mcpServers }, null, 2)}\n`, { mode: 0o600 });
    }
    return this.warnings;
  }
}
