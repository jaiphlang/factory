// `jaiph-factory ledger`: where the ledger is kept, moving it to another
// backend (move.mjs), and the old copies set aside (set-aside.mjs). The
// launcher parses the arguments and says whether its factory is running.

import { keptIn, moveLedger } from "./move.mjs";
import { listSetAside, removeSetAside } from "./set-aside.mjs";

export const LEDGER_USAGE = "use: jaiph-factory ledger [move --to files|sqlite|postgres | set-aside [--remove <name>]]";

const size = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`);

// Returns the exit code; `say` and `warn` print a line each.
export async function ledgerCommand(ledgerDir, { action, to, remove, running = false, env = process.env, say = console.log, warn = console.error }) {
  if (action === undefined) {
    const kept = keptIn(ledgerDir);
    say(`${ledgerDir} is kept in ${kept.backend}${kept.schema ? ` (Postgres schema ${kept.schema})` : ""}`);
    const aside = await listSetAside(ledgerDir, env).catch(() => []);
    if (aside.length) say(`${aside.length} old cop${aside.length === 1 ? "y is" : "ies are"} set aside: jaiph-factory ledger set-aside lists them`);
    return 0;
  }
  if (action === "set-aside") {
    if (remove) {
      say(`deleted ${await removeSetAside(ledgerDir, remove, env)}`);
      return 0;
    }
    const aside = await listSetAside(ledgerDir, env);
    if (!aside.length) say("nothing is set aside");
    for (const entry of aside) say(`${entry.name}  ${entry.kind === "files" ? `${size(entry.bytes)}  ${entry.where}` : entry.where}`);
    if (aside.length) say("delete one with: jaiph-factory ledger set-aside --remove <name>");
    return 0;
  }
  if (action !== "move" || !to) {
    warn(`jaiph-factory: ${LEDGER_USAGE}`);
    return 2;
  }
  if (running) {
    warn("jaiph-factory: the factory for this repository is running: stop it first (jaiph-factory stop)");
    return 1;
  }
  try {
    const moved = await moveLedger(ledgerDir, { to, env });
    say(`moved the ledger from ${moved.from} to ${moved.to}: ${moved.issues} issues, ${moved.rows} log rows, checked`);
    if (moved.aside) say(`what ${moved.to} held before is set aside: ${moved.aside}`);
    if (moved.left) say(`the ${moved.from} copy it was moved from is set aside: ${moved.left}`);
    say(`the factory opens it from ${moved.to} on its next start; FACTORY_LEDGER may be left unset`);
    return 0;
  } catch (error) {
    warn(`jaiph-factory: the ledger was not moved: ${error.message}`);
    return 1;
  }
}
