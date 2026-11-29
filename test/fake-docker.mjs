// A stand-in `docker` program in a temporary directory: an executable script
// that records each call, hangs on the verbs that have a `hang-<verb>` file
// beside it, answers `run` with a listening line while `listen` exists, and answers `version` with a failure while `down` exists.

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function standIn(t) {
  const dir = mkdtempSync(join(tmpdir(), "fake-docker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const program = join(dir, "docker");
  writeFileSync(program, `#!/bin/sh\necho "$*" >> "${dir}/calls"\nif [ -e "${dir}/hang-$1" ]; then exec sleep 30; fi\nif [ "$1" = run ] && [ -e "${dir}/listen" ]; then echo "listening on http://127.0.0.1:1 " >&2; exec sleep 30; fi\nif [ "$1" = version ] && [ -e "${dir}/down" ]; then exit 1; fi\necho "out $1"\n`);
  chmodSync(program, 0o755);
  return {
    program,
    hang: (verb) => writeFileSync(join(dir, `hang-${verb}`), ""),
    release: (verb) => rmSync(join(dir, `hang-${verb}`), { force: true }),
    listen: (on = true) => (on ? writeFileSync(join(dir, "listen"), "") : rmSync(join(dir, "listen"), { force: true })),
    down: () => writeFileSync(join(dir, "down"), ""),
    up: () => rmSync(join(dir, "down"), { force: true }),
    calls: () => { try { return readFileSync(join(dir, "calls"), "utf8").split("\n").filter(Boolean); } catch { return []; } },
  };
}
