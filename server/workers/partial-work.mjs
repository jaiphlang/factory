// The partial work of a run cut off by its budget, read where its scratch
// clones are. A local agent container keeps them in its own /scratch volume,
// so the connector runs this there (factory/budget.mjs keeps what it finds).
// It runs as the agent user, in the agent's own sandbox, and only reads:
// a separate index, so the agent's own staging is left as it was.

// Run in the container by DockerConnector.partialWork: the scratch clones of
// one issue (/scratch/<name>-<id>), each with its base and its diff.
export const PARTIAL_WORK = `
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const id = process.argv[1];
const found = [];
for (const name of fs.existsSync("/scratch") ? fs.readdirSync("/scratch") : []) {
  if (!name.endsWith("-" + id)) continue;
  const dir = path.join("/scratch", name);
  try { if (!fs.statSync(path.join(dir, ".git")).isDirectory()) continue; } catch { continue; }
  const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, ".git", "factory-budget-index") };
  const git = (...args) => execFileSync("git", ["-c", "safe.directory=*", "-C", dir, ...args], { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  let base = "";
  for (const find of [() => git("rev-parse", "--verify", "origin/HEAD^{commit}"), () => git("reflog", "--format=%H", "HEAD").trim().split("\\n").at(-1)]) {
    try { const found = find().trim(); if (/^[0-9a-f]{40,64}$/.test(found)) { base = found; break; } } catch {}
  }
  let diff = "";
  try { git("read-tree", "HEAD"); git("add", "-A"); diff = git("diff", "--cached", "--binary", base || "HEAD"); } catch {}
  found.push({ name, base, diff });
}
process.stdout.write(JSON.stringify(found));
`;
