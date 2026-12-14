// README Command line table lists every launcher command and ledger flags.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readme = readFileSync(join(root, "README.md"), "utf8");
const factory = readFileSync(join(root, "bin/factory"), "utf8");

const table = readme.slice(
  readme.indexOf("## Command line"),
  readme.indexOf("## Documentation"),
);

test("every COMMANDS entry appears in the README Command line table", () => {
  const match = factory.match(/const COMMANDS = \[([^\]]+)\]/);
  assert.ok(match, "bin/factory declares COMMANDS");
  const commands = match[1].match(/"([^"]+)"/g).map((s) => s.slice(1, -1));
  for (const command of commands) {
    assert.match(table, new RegExp(`\\| \`${command}\` \\|`), `${command} is in the table`);
  }
});

test("ledger row matches launcher help and links to the move docs", () => {
  assert.match(table, /\| `ledger` \| `--workspace <repo>` \|/);
  assert.match(table, /\| \| `move --to files\\\|sqlite\\\|postgres` \|/);
  assert.match(table, /\| \| `set-aside \[--remove <name>\]` \|/);
  assert.match(table, /docs\/ledger\.md#moving-a-ledger-between-backends/);
});
