// Env keys the served workflows declare (`use KEY ...` on a script, a named
// prompt or an imported script). jaiph serve refuses to start while a
// declared key is not granted, and the workflows in the clone can be newer
// than this installation: a landed patch may add a flow together with the
// grant its new key needs, and the grant only takes effect once you pull it
// and restart. Until then the worker grants such keys empty, so it still
// starts; an empty grant never hands a host value to a flow. Landing a
// workflow change still refuses a key that is neither in `grants` of
// contract.json nor in factory.json `ship_env` (validate in flows/steps/land.jh).

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The keys both workers grant, from contract.json: the landing check reads
// the same list, so it loads the workflows the way the workers do.
export const GRANTED = JSON.parse(readFileSync(new URL("../../contract.json", import.meta.url), "utf8")).grants;

// `--env` arguments for GRANTED. `values` maps each key to its value, or to
// null to forward the host's value.
export function grantArgs(values) {
  return GRANTED.flatMap((key) => {
    if (!(key in values)) throw new Error(`no value for ${key}, which contract.json grants`);
    return ["--env", values[key] === null ? key : `${key}=${values[key]}`];
  });
}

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

// The declared keys `granted` (key names) leaves out.
export function missingGrants(dir, granted) {
  const have = new Set(granted);
  return declaredEnv(dir).filter((key) => !have.has(key));
}

// Key names in a `--env KEY` / `--env KEY=VALUE` argument list.
export function grantedKeys(args) {
  return args.flatMap((arg, index) => (args[index - 1] === "--env" ? [arg.split("=")[0]] : []));
}
