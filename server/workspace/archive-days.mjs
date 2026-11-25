// The archive's days, for its size cap: what each day weighs, compressing a
// day into one tarball, and deleting one. Asynchronous throughout, so a
// large archive never blocks the event loop. Only archive.mjs uses this.

import { execFile } from "node:child_process";
import { lstat, mkdir, readdir, readlink, rename, rm } from "node:fs/promises";
import { join } from "node:path";

const DATE_DIR = /^\d{4}-\d{2}-\d{2}$/;
const TARBALL = /^(\d{4}-\d{2}-\d{2})\.tar\.gz$/;

export function tar(args) {
  return new Promise((done, fail) => {
    execFile("tar", args, { maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) fail(new Error(`tar ${args[0]}: ${String(stderr || error.message).trim().split("\n")[0]}`));
      else done(stdout);
    });
  });
}

// Every entry under `dir`, by relative path: "d" for a directory, else its
// kind and size. Symlinks are listed, never followed. null when `dir` is gone.
export async function treeOf(dir) {
  const tree = new Map();
  const walk = async (path, prefix) => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(path, entry.name);
      if (entry.isDirectory()) {
        tree.set(relative, "d");
        await walk(full, relative);
      } else if (entry.isSymbolicLink()) tree.set(relative, `l:${await readlink(full)}`);
      else tree.set(relative, `f:${(await lstat(full)).size}`);
    }
  };
  try {
    await walk(dir, "");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  return tree;
}

export const bytesOf = (tree) => [...tree.values()].reduce((sum, value) => sum + (value.startsWith("f:") ? Number(value.slice(2)) : 0), 0);

export function sameTree(a, b) {
  if (!a || !b || a.size !== b.size) return false;
  for (const [path, value] of a) if (b.get(path) !== value) return false;
  return true;
}

// [{ date, bytes, compressed }]. A day is compressed when it is only a
// tarball; a day with runs archived after it was compressed is not. The
// size of a day directory comes from `sizes` when known, and is kept there.
export async function archiveDays(root, sizes) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const days = new Map();
  const day = (date) => days.get(date) ?? days.set(date, { date, bytes: 0, compressed: true }).get(date);
  for (const entry of entries) {
    const packed = TARBALL.exec(entry.name);
    if (packed && entry.isFile()) {
      day(packed[1]).bytes += (await lstat(join(root, entry.name)).catch(() => ({ size: 0 }))).size;
    } else if (DATE_DIR.test(entry.name) && entry.isDirectory()) {
      if (!sizes.has(entry.name)) sizes.set(entry.name, bytesOf(await treeOf(join(root, entry.name)) ?? new Map()));
      const found = day(entry.name);
      found.bytes += sizes.get(entry.name);
      found.compressed = false;
    }
  }
  return [...days.values()];
}

// One tarball per day: <date>.tar.gz, holding <date>/<run>/... A day that
// already has one is unpacked into its directory first, so the new tarball
// holds both. The directory goes only once the new tarball lists every
// entry it had. The tarball is written under `partialDir`, in the same
// filesystem, and renamed into place.
export async function compressDay(root, date, partialDir) {
  const dir = join(root, date);
  const tarball = join(root, `${date}.tar.gz`);
  const partial = join(partialDir, `${date}.tar.gz`);
  if (await lstat(tarball).then(() => true, () => false)) await tar(["-xzf", tarball, "-C", root]);
  const expected = await treeOf(dir);
  if (!expected) return false;
  await mkdir(partialDir, { recursive: true });
  await rm(partial, { force: true });
  try {
    await tar(["-czf", partial, "-C", root, date]);
    const listed = new Set((await tar(["-tzf", partial])).split("\n").map((line) => line.replace(/\/+$/, "")).filter(Boolean));
    const missing = [...expected.keys()].find((path) => !listed.has(`${date}/${path}`));
    if (missing !== undefined) throw new Error(`the tarball lacks ${date}/${missing}`);
    await rename(partial, tarball);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
  await rm(dir, { recursive: true, force: true });
  return true;
}

export async function deleteDay(root, date) {
  await rm(join(root, `${date}.tar.gz`), { force: true });
  await rm(join(root, date), { recursive: true, force: true });
}
