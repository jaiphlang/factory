// The .jaiph directory as the UI sees it: a tree to browse, files to read,
// and compile diagnostics for an edit that is not saved yet.
//
// Reads come from the factory's clone, which is what the factory runs.
// Nothing here writes to the clone: a save goes through the save_files def.

import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";

import { FileError } from "../core/errors.mjs";
import { SHIPPED } from "./repo.mjs";

const MAX_BYTES = 512 * 1024;
// Runtime directories: browsed elsewhere in the UI, never edited as files.
const RUNTIME = [".jaiph/runs", ".jaiph/tmp", ".jaiph/factory/state"];
const TEXT = /\.(jh|md|json|txt|ya?ml|sh|py|js|mjs|cjs|ts|toml|lock|gitignore)$|(^|\/)(LICENSE|NOTICE|README)[^/]*$/i;

// True when `path` resolves under `root` after following symlinks. A link that
// leaves the clone, or a missing path, is false (same answer as "no such file").
function underRoot(path, root) {
  try {
    const realRoot = realpathSync(root);
    const real = realpathSync(path);
    return real === realRoot || real.startsWith(realRoot + sep);
  } catch {
    return false;
  }
}

// A path the UI may open: under .jaiph/, or under the workflows directory
// `flowsRel` when the "flows" setting puts it elsewhere.
export function checkPath(path, flowsRel = ".jaiph/factory/flows") {
  const value = String(path ?? "");
  const parts = value.split("/");
  const inside = parts[0] === ".jaiph" || value.startsWith(`${flowsRel}/`);
  if (!inside || parts.length < 2 || parts.some((part) => !part || part === "." || part === ".." || part.includes("\\") || part.includes("\0"))) {
    throw new FileError(`only files under .jaiph/ or ${flowsRel}/ can be opened here`);
  }
  if (parts.includes(".git")) throw new FileError("not a workflow file");
  if (RUNTIME.some((dir) => value === dir || value.startsWith(`${dir}/`))) {
    throw new FileError("runtime files are not edited here; see the Runs and Issues pages");
  }
  return value;
}

export class Files {
  constructor(config) {
    this.config = config;
    this.queue = Promise.resolve();
    this.checkDir = join(config.stateDir, "check");
    this.checkHead = "";
  }

  tree() {
    const root = this.config.cloneDir;
    const entries = [];
    const walk = (relative) => {
      for (const name of readdirSync(join(root, relative)).sort()) {
        const path = `${relative}/${name}`;
        if (name === ".git" || RUNTIME.includes(path)) continue;
        const absolute = join(root, path);
        // A symlink that leaves the clone is listed as non-editable and never walked.
        if (!underRoot(absolute, root)) {
          entries.push({ path, dir: false, size: 0, editable: false });
          continue;
        }
        const stat = statSync(absolute);
        if (stat.isDirectory()) {
          entries.push({ path, dir: true });
          walk(path);
        } else {
          entries.push({ path, dir: false, size: stat.size, editable: TEXT.test(path) && stat.size <= MAX_BYTES });
        }
      }
    };
    if (existsSync(join(root, ".jaiph")) && underRoot(join(root, ".jaiph"), root)) walk(".jaiph");
    // Served workflows outside .jaiph (the "flows" setting) are listed too.
    const flows = this.config.flowsRel;
    const flowsAbs = join(root, flows);
    if (!flows.startsWith(".jaiph/") && existsSync(flowsAbs) && underRoot(flowsAbs, root)) {
      const parts = flows.split("/");
      for (let index = 1; index < parts.length; index += 1) entries.push({ path: parts.slice(0, index).join("/"), dir: true });
      entries.push({ path: flows, dir: true });
      walk(flows);
    }
    return entries;
  }

  read(path) {
    const relative = checkPath(path, this.config.flowsRel);
    const file = join(this.config.cloneDir, relative);
    // Follow links, then refuse anything whose real path is outside the clone.
    if (!underRoot(file, this.config.cloneDir)) throw new FileError(`no such file: ${path}`);
    if (!statSync(file).isFile()) throw new FileError(`no such file: ${path}`);
    if (statSync(file).size > MAX_BYTES) throw new FileError("this file is too large to edit here");
    const data = readFileSync(file);
    if (data.includes(0)) throw new FileError("this is a binary file");
    return data.toString("utf8");
  }

  readShipped(shippedPath) {
    const parts = String(shippedPath).split("/");
    if (!SHIPPED.includes(parts[0]) || parts.some((part) => !part || part === "..")) throw new FileError("not a shipped file");
    const file = join(this.config.home, ...parts);
    if (!existsSync(file)) throw new FileError("not a shipped file");
    return readFileSync(file, "utf8");
  }

  // Compiles an unsaved edit and returns the diagnostics for that file.
  // The edit is written into a private copy of .jaiph, never into the clone.
  check(path, content, head) {
    const job = this.queue.then(() => this.checkNow(checkPath(path, this.config.flowsRel), String(content), head));
    this.queue = job.catch(() => {});
    return job;
  }

  async checkNow(path, content, head) {
    if (!path.endsWith(".jh")) return { diagnostics: [], checked: false };
    if (Buffer.byteLength(content) > MAX_BYTES) throw new FileError("this file is too large to check");
    if (this.checkHead !== head || !existsSync(this.checkDir)) {
      rmSync(this.checkDir, { recursive: true, force: true });
      mkdirSync(this.checkDir, { recursive: true });
      const filter = (source) => !RUNTIME.some((dir) => source.endsWith(dir)) && !source.endsWith("/.git");
      cpSync(join(this.config.cloneDir, ".jaiph"), join(this.checkDir, ".jaiph"), { recursive: true, filter });
      const flows = this.config.flowsRel;
      if (!flows.startsWith(".jaiph/") && existsSync(join(this.config.cloneDir, flows))) {
        cpSync(join(this.config.cloneDir, flows), join(this.checkDir, flows), { recursive: true, filter });
      }
      this.checkHead = head;
    }
    const file = join(this.checkDir, path);
    const original = existsSync(file) ? readFileSync(file) : null;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    try {
      // An edit to a factory flow can break a file that imports it, so the
      // whole flows directory is compiled.
      const inFlows = path.startsWith(`${this.config.flowsRel}/`);
      const target = inFlows ? join(this.checkDir, this.config.flowsRel) : file;
      const [command, ...prefix] = this.config.jaiph;
      const output = await new Promise((done) => {
        execFile(command, [...prefix, "compile", "--json", "--workspace", this.checkDir, target],
          { cwd: this.checkDir, timeout: 30000, maxBuffer: 8 * 1024 * 1024 },
          (error, stdout, stderr) => done({ stdout, stderr, failed: Boolean(error) }));
      });
      let list = [];
      try {
        list = JSON.parse(output.stdout || "[]");
      } catch {
        if (output.failed) list = [{ file, line: 1, col: 1, code: "E_COMPILE", message: (output.stderr || output.stdout).trim().slice(0, 600) }];
      }
      const prefixLength = this.checkDir.length + 1;
      const seen = new Set();
      const diagnostics = [];
      for (const item of list) {
        const relative = String(item.file ?? "").startsWith(this.checkDir) ? item.file.slice(prefixLength) : String(item.file ?? "");
        const key = `${relative}:${item.line}:${item.col}:${item.message}`;
        if (seen.has(key)) continue;
        seen.add(key);
        diagnostics.push({ path: relative, here: relative === path, line: item.line ?? 1, col: item.col ?? 1, code: item.code ?? "", message: item.message ?? "" });
      }
      return { diagnostics, checked: true };
    } finally {
      if (original === null) rmSync(file, { force: true });
      else writeFileSync(file, original);
    }
  }
}
