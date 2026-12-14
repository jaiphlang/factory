// README CLI reference lists every launcher command and ledger flags, with Diátaxis cues.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readme = readFileSync(join(root, "README.md"), "utf8");
const factory = readFileSync(join(root, "bin/factory"), "utf8");

const table = readme.slice(
  readme.indexOf("## CLI reference"),
  readme.indexOf("## Documentation"),
);

test("README signposts how-to path, CLI reference, and Documentation index", () => {
  assert.match(readme, /## Install\n\nHow-to path:/);
  assert.match(readme, /## CLI reference\n\nCommand and flag lookup/);
  assert.match(readme, /## Documentation\n\nIndex of topic pages/);
});

test("every COMMANDS entry appears in the README CLI reference table", () => {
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
