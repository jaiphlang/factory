// One drop-folder entry. A symlink is refused wherever it points, including
// when the target is also inside the inbox: the entry itself must be a
// regular file, and its path must stay under the inbox. The open does not
// follow a link swapped in after that check.

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";

import { ActionError } from "../core/errors.mjs";

const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export class InboxRefusal extends Error {
  constructor(file, reason, key) {
    super(`not reading ${file}: ${reason}`);
    this.file = String(file);
    this.reason = reason;
    this.key = key;
  }
}

function leaves(name) {
  return { ok: false, name, reason: "the path leaves the inbox", key: `path:${name}` };
}

// lstat only. A symlink is a refusal here, before realpath or open, so the
// target is never resolved and never read.
export function inboxStat(dir, name) {
  const fileName = String(name);
  if (!fileName || fileName === "." || fileName === ".." || fileName.includes("/") || fileName.includes("\0")) return leaves(fileName);
  const root = resolve(dir);
  const path = resolve(root, fileName);
  if (path !== join(root, fileName)) return leaves(fileName);
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return { ok: false, skip: true, name: fileName, reason: "", key: `missing:${fileName}` };
    return { ok: false, name: fileName, reason: error.message, key: `err:${fileName}` };
  }
  const key = `${stat.dev}:${stat.ino}`;
  if (stat.isSymbolicLink()) return { ok: false, name: fileName, reason: "links are not read", key };
  if (!stat.isFile()) return { ok: false, name: fileName, reason: "not a regular file", key };
  let realRoot;
  let realPath;
  try {
    realRoot = realpathSync(root);
    realPath = realpathSync(path);
  } catch (error) {
    return { ok: false, name: fileName, reason: error.message, key };
  }
  if (realPath !== realRoot && !realPath.startsWith(realRoot + sep)) return { ok: false, name: fileName, reason: "the path leaves the inbox", key };
  return { ok: true, name: fileName, path, size: stat.size, key };
}

// `givenPath`, when passed, must be this inbox entry. A different path is
// not opened. `tooBig` is the error a patch over the size limit already uses.
export function readInboxText(dir, name, { maxBytes, tooBig, givenPath } = {}) {
  const entry = inboxStat(dir, name);
  if (!entry.ok) {
    if (entry.skip) {
      const missing = new Error(`no such file: ${entry.name}`);
      missing.code = "ENOENT";
      throw missing;
    }
    throw new InboxRefusal(entry.name, entry.reason, entry.key);
  }
  if (givenPath !== undefined && resolve(givenPath) !== entry.path) throw new InboxRefusal(entry.name, "the path leaves the inbox", `path:${entry.name}`);
  if (maxBytes != null && entry.size > maxBytes) throw new ActionError(tooBig);
  if (typeof constants.O_NOFOLLOW !== "number") throw new InboxRefusal(entry.name, "links are not read", entry.key);
  let fd;
  try {
    fd = openSync(entry.path, OPEN_FLAGS);
    const opened = fstatSync(fd);
    const key = `${opened.dev}:${opened.ino}`;
    if (!opened.isFile() || key !== entry.key) throw new InboxRefusal(entry.name, "not a regular file", key);
    if (maxBytes != null && opened.size > maxBytes) throw new ActionError(tooBig);
    return readFileSync(fd, "utf8");
  } catch (error) {
    if (error instanceof InboxRefusal || error instanceof ActionError) throw error;
    try {
      if (lstatSync(entry.path).isSymbolicLink()) throw new InboxRefusal(entry.name, "links are not read", entry.key);
    } catch (again) {
      if (again instanceof InboxRefusal) throw again;
    }
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
