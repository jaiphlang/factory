// Env keys the served workflows declare (`use KEY ...` on a script, a named
// prompt or an imported script). jaiph serve refuses to start while a
// declared key is not granted, and the workflows in the clone can be newer
// than this installation: a landed patch may add a flow together with the
// grant its new key needs, and the grant only takes effect once you pull it
// and restart. Until then the worker grants such keys empty, so it still
// starts; an empty grant never hands a host value to a flow.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const USE = /^\s*(?:export\s+)?(?:script|prompt|import\s+script)\b[^\n]*?\buse((?:\s+[A-Za-z_][A-Za-z0-9_]*)+)\s*(?:=|$)/gm;

export function declaredEnv(dir) {
  const keys = new Set();
  const walk = (path) => {
    let entries;
    try {
      entries = readdirSync(path, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".jh")) {
        for (const match of readFileSync(full, "utf8").matchAll(USE)) {
          for (const key of match[1].trim().split(/\s+/)) keys.add(key);
        }
      }
    }
  };
  walk(dir);
  return [...keys].sort();
}

export const flowsDir = (config) => join(config.cloneDir, config.flowsRel);

// The declared keys `granted` (key names) leaves out.
export function missingGrants(dir, granted) {
  const have = new Set(granted);
  return declaredEnv(dir).filter((key) => !have.has(key));
}

// Key names in a `--env KEY` / `--env KEY=VALUE` argument list.
export function grantedKeys(args) {
  return args.flatMap((arg, index) => (args[index - 1] === "--env" ? [arg.split("=")[0]] : []));
}
