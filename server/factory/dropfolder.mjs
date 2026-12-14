// The drop folder: a regular file dropped into it becomes an issue.
// A symlink, or anything else that is not a regular file under the inbox,
// stays where it is. The refusal is logged once per entry, not on every scan.

import { readdirSync, renameSync } from "node:fs";
import { join } from "node:path";

import { InboxRefusal, inboxStat, readInboxText } from "./inbox-file.mjs";

// Any *.md or *.txt file dropped into the drop folder becomes an issue:
// first line is the title, the rest is the body. A *.patch or *.diff file
// is a submitted patch (submit.mjs).
export async function ingestDropFolder(factory) {
  const dir = join(factory.store.dir, "inbox");
  const live = new Set();
  for (const name of readdirSync(dir)) {
    const patch = /\.(patch|diff)$/i.test(name);
    if (!patch && !/\.(md|txt)$/i.test(name)) continue;
    const path = join(dir, name);
    const entry = inboxStat(dir, name);
    if (!entry.ok) {
      if (!entry.skip) {
        live.add(entry.key);
        noteRefusal(factory, entry);
      }
      continue;
    }
    try {
      if (patch) {
        await factory.ingestPatchFile(path, name);
      } else {
        const text = readInboxText(dir, name);
        const [first, ...rest] = text.split("\n");
        const title = first.replace(/^#+\s*/, "").trim() || name;
        await factory.store.createIssue({ title, body: rest.join("\n").trim(), source: "file", by: "file" });
      }
      renameSync(path, join(dir, "processed", `${Date.now()}-${name}`));
    } catch (error) {
      if (error instanceof InboxRefusal) {
        live.add(error.key);
        noteRefusal(factory, error);
        continue;
      }
      factory.log(`could not ingest ${name}: ${error.message}`);
    }
  }
  const seen = factory.inboxRefusals;
  if (!seen) return;
  for (const key of seen.keys()) if (!live.has(key)) seen.delete(key);
}

// Same entry (same inode) and the same reason: one line, until it is gone.
function noteRefusal(factory, entry) {
  const name = entry.name ?? entry.file;
  const line = `not reading ${name}: ${entry.reason}`;
  factory.inboxRefusals ??= new Map();
  if (factory.inboxRefusals.get(entry.key) === line) return;
  factory.inboxRefusals.set(entry.key, line);
  factory.log(line);
}
