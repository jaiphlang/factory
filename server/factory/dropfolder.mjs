// The drop folder: files dropped into it become issues.

import { readFileSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";

// Any *.md or *.txt file dropped into the drop folder becomes an issue:
// first line is the title, the rest is the body. A *.patch or *.diff file
// is a submitted patch (submit.mjs).
export async function ingestDropFolder(factory) {
  const dir = join(factory.store.dir, "inbox");
  for (const name of readdirSync(dir)) {
    const patch = /\.(patch|diff)$/i.test(name);
    if (!patch && !/\.(md|txt)$/i.test(name)) continue;
    const path = join(dir, name);
    try {
      if (patch) {
        await factory.ingestPatchFile(path, name);
      } else {
        const text = readFileSync(path, "utf8");
        const [first, ...rest] = text.split("\n");
        const title = first.replace(/^#+\s*/, "").trim() || name;
        await factory.store.createIssue({ title, body: rest.join("\n").trim(), source: "file", by: "file" });
      }
      renameSync(path, join(dir, "processed", `${Date.now()}-${name}`));
    } catch (error) {
      factory.log(`could not ingest ${name}: ${error.message}`);
    }
  }
}
