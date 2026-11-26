// Skills: instructions a human gives the agents beyond the workflows.
//
// A skill is a folder under .jaiph/factory/skills with a SKILL.md. Which
// steps see it is recorded in .jaiph/factory/skills.json; the workflows list
// the assigned skills in that step's prompts.
//
// Agents cannot change any of this: it lives under .jaiph, and a patch from
// an issue that touches .jaiph is refused. Every change made here is a set
// of files for the validated save path.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { SkillError } from "../core/errors.mjs";
import { githubProject, repoPath } from "../core/github.mjs";

export const STEPS = [
  { id: "triage", label: "Triage", detail: "reads the repository and plans" },
  { id: "build", label: "Build", detail: "writes the patch" },
  { id: "merge", label: "Review & check", detail: "reviews, and resolves conflicts in the check" },
  { id: "flows", label: "Workflow edits", detail: "changes .jaiph" },
  { id: "audit", label: "Audits", detail: "scheduled, read-only" },
];
const STEP_IDS = STEPS.map((step) => step.id);
const NAME = /^[a-z0-9][a-z0-9_-]{0,48}$/;
const SKILLS_FILE = ".jaiph/factory/skills.json";


function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new SkillError(`${file} is not valid JSON: ${error.message}`);
  }
}

function steps(value) {
  const list = Array.isArray(value) ? value : [];
  const unknown = list.filter((step) => !STEP_IDS.includes(step));
  if (unknown.length) throw new SkillError(`unknown step: ${unknown.join(", ")}; steps are ${STEP_IDS.join(", ")}`);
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

// Whether `href` lies under `${base}/repos/<owner>/<repo>/`. Owner and repo
// match case-insensitively, as GitHub does; the base and the rest exactly.
function insideRepo(href, base, owner, repo) {
  const prefix = `${base}/repos/`;
  const own = `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/`.toLowerCase();
  return href.startsWith(prefix) && href.slice(prefix.length, prefix.length + own.length).toLowerCase() === own;
}

// GETs `url`, following a redirect only when `allowed(href)` says so, so the
// token never goes where `allowed` refuses. `refuse` is the error to throw.
async function guardedGet(url, headers, allowed, refuse) {
  let href = url;
  for (let hop = 0; hop < 4; hop += 1) {
    const response = await fetch(href, { headers, redirect: "manual", signal: AbortSignal.timeout(20000) });
    if (response.status < 300 || response.status > 399 || !response.headers.get("location")) return response;
    const next = URL.canParse(response.headers.get("location"), href) ? new URL(response.headers.get("location"), href).href : "";
    if (!allowed(next)) throw refuse();
    href = next;
  }
  throw refuse();
}

export class Skills {
  constructor(config) {
    this.config = config;
    this.root = join(config.cloneDir, ".jaiph", "factory");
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
    if (!this.skills().some((skill) => skill.name === name)) throw new SkillError(`no such skill: ${name}`);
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
    if (!NAME.test(String(name ?? ""))) throw new SkillError("a skill name is lowercase letters, digits, - or _");
    if (this.skills().some((skill) => skill.name === name)) throw new SkillError(`a skill named ${name} already exists; edit it on the Flows page`);
    const summary = String(description ?? "").replace(/\s+/g, " ").trim();
    if (!summary) throw new SkillError("say in one line when an agent should use this skill");
    if (!String(body ?? "").trim()) throw new SkillError("a skill needs instructions");
    const text = `---\nname: ${name}\ndescription: ${summary.replace(/"/g, "'")}\n---\n\n${String(body).trim()}\n`;
    return [
      { path: `.jaiph/factory/skills/${name}/SKILL.md`, content: text },
      this.assignmentsFile({ ...this.skillAssignments(), [name]: steps(stages) }),
    ];
  }

  // The files to save for a skill fetched from elsewhere and reviewed.
  installSkill({ name, files, stages }) {
    if (!NAME.test(String(name ?? ""))) throw new SkillError("a skill name is lowercase letters, digits, - or _");
    if (this.skills().some((skill) => skill.name === name)) throw new SkillError(`a skill named ${name} already exists`);
    const list = Array.isArray(files) ? files : [];
    if (!list.some((file) => file.path === "SKILL.md")) throw new SkillError("a skill needs a SKILL.md");
    if (list.length > 60) throw new SkillError("a skill has at most 60 files");
    const out = list.map((file) => {
      const parts = String(file.path ?? "").split("/");
      if (parts.some((part) => !part || part === "." || part === ".." || part.includes("\\"))) throw new SkillError(`invalid file path in the skill: ${file.path}`);
      return { path: `.jaiph/factory/skills/${name}/${parts.join("/")}`, content: String(file.content ?? "") };
    });
    out.push(this.assignmentsFile({ ...this.skillAssignments(), [name]: steps(stages) }));
    return out;
  }

  removeSkill(name) {
    if (!this.skills().some((skill) => skill.name === name)) throw new SkillError(`no such skill: ${name}`);
    const assigned = { ...this.skillAssignments() };
    delete assigned[name];
    return { files: [this.assignmentsFile(assigned)], remove: [`.jaiph/factory/skills/${name}`] };
  }

  // Fetches a skill folder from a public or token-readable GitHub repository
  // for a human to read before it is added. Nothing is saved here.
  async fetchGithubSkill({ source, path = "", ref = "" }, token = "") {
    let repo;
    try {
      repo = repoPath(source);
    } catch {
      throw new SkillError("the source is a GitHub repository: owner/repo");
    }
    const folder = String(path).replace(/^\/+|\/+$/g, "").replace(/\/?SKILL\.md$/i, "");
    if (folder.split("/").some((part) => part === "." || part === "..")) throw new SkillError("invalid path");
    const base = (this.config.githubApi || "https://api.github.com").replace(/\/+$/, "");
    const headers = { accept: "application/vnd.github+json", "user-agent": "jaiph-factory", ...(token ? { authorization: `Bearer ${token}` } : {}) };
    const typed = githubProject(source);
    const outside = (what) => () => new SkillError(`GitHub gave a file address outside ${source}: ${what}`);
    // The canonical owner/repo comes only from the repository's own record,
    // so a different case or a renamed repository still works. A renamed
    // repository's record may redirect to its id on the same base.
    const byId = (href) => href.startsWith(`${base}/repositories/`) && /^[0-9]+$/.test(href.slice(base.length + 14));
    const isRecord = (href) => href.length === base.length + repo.length && insideRepo(`${href}/`, base, typed.owner, typed.repo);
    const record = await guardedGet(`${base}${repo}`, headers, (href) => isRecord(href) || byId(href), outside("(repository)"));
    if (!record.ok) throw new SkillError(`GitHub answered ${record.status} for ${source}`);
    const own = githubProject((await record.json()).full_name);
    if (!own) throw new SkillError(`GitHub gave no owner/repo for ${source}`);
    const inside = (href) => insideRepo(href, base, own.owner, own.repo);
    const canonical = `${base}/repos/${encodeURIComponent(own.owner)}/${encodeURIComponent(own.repo)}`;
    const files = [];
    const walk = async (dir) => {
      // The token goes only to this repository's paths, each part encoded.
      const response = await guardedGet(`${canonical}/contents/${dir.split("/").map(encodeURIComponent).join("/")}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`, headers, inside, outside(dir || "(root)"));
      if (!response.ok) throw new SkillError(`GitHub answered ${response.status} for ${source}/${dir || "(root)"}`);
      const listing = await response.json();
      if (!Array.isArray(listing)) throw new SkillError(`${dir || "the path"} is not a folder`);
      for (const entry of listing) {
        if (files.length >= 60) throw new SkillError("this folder has more than 60 files; a skill should be smaller");
        if (entry.type === "dir") await walk(entry.path);
        else if (entry.type === "file") {
          if (entry.size > 256 * 1024) continue;
          // URL() resolves "..", so the check sees where the request goes.
          if (!URL.canParse(entry.url) || !inside(new URL(entry.url).href)) throw outside(entry.path)();
          const blob = await guardedGet(new URL(entry.url).href, headers, inside, outside(entry.path));
          if (!blob.ok) throw new SkillError(`GitHub answered ${blob.status} for ${entry.path}`);
          const data = Buffer.from((await blob.json()).content ?? "", "base64");
          if (data.includes(0)) continue;
          files.push({ path: folder ? entry.path.slice(folder.length + 1) : entry.path, content: data.toString("utf8") });
        }
      }
    };
    await walk(folder);
    const skill = files.find((file) => file.path === "SKILL.md");
    if (!skill) throw new SkillError(`${source}/${folder || ""} has no SKILL.md`);
    const meta = frontmatter(skill.content);
    const guess = (meta.name || folder.split("/").pop() || source.split("/")[1]).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    return { name: guess, description: meta.description, source: `${source}${folder ? `/${folder}` : ""}${ref ? `@${ref}` : ""}`, files };
  }
}
