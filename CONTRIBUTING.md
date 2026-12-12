# Contributing

How to change this repository. Coding agents should also read [AGENT.md](AGENT.md), which the tests enforce.

## Tests and the check

```bash
npm test                # unit, end-to-end and architecture tests
jaiph test flows        # prompt-mocked workflow tests
npm run chaos           # optional, slow; several factories under seeded faults (docs/chaos.md)
bin/release notes       # the release notes CHANGELOG.md gives this version (docs/releases.md)
```

No dependencies and no build step: Node 20 or later, plain ES modules, static files. Do not add a package or a bundler. The one exception is the optional `pg` for the Postgres ledger ([AGENT.md](AGENT.md)); its tests run when `FACTORY_TEST_POSTGRES_URL` names a server (`npm install` first) and are skipped otherwise.

Unit tests sit next to the file they test (`*.test.mjs`). Behaviour that crosses packages goes in `test/`, in the file for its topic. Add or update a test with every behaviour change. Run the narrowest test first; finish with `npm test`.

After editing anything in `flows/`: `find flows -name '*.jh' -print0 | xargs -0 jaiph format`, `jaiph compile flows`, `jaiph test flows`. If you add or change a def the control plane calls, update `contract.json` and the caller in `server/factory/stages.mjs` together.

Not covered by an automated test: Docker isolation (checked by hand with the demo agent) and a full build with a real model.

## Architecture caps

`npm test` fails when any of these is broken (`test/architecture.test.mjs`):

- **Layers.** Imports point only downward, in the order given in [Architecture](docs/architecture.md). No cycles.
- **Public entries.** Outside a package, import only its `index.mjs` (`server/core` files are each public).
- **Small files.** At most 400 lines per source file. Split a file before raising the cap.
- **Low fan-out.** At most 8 imports per source file. The only exceptions are listed in the test with a reason.
- **Docs.** One topic per page under `docs/`, a `**Summary.**` paragraph first, at most 200 lines, and links that resolve. The only pages allowed to be longer are listed in the test with a reason.

## AGENT.md rules

[AGENT.md](AGENT.md) is the owner of how agents work here. The rules that matter for a patch:

- One fact, one owner: a rule is stated in full on one docs page; other pages link to it. If you change behaviour, change its owner page in the same change.
- The UI audience is expert. Build DOM with `h()` from `web/lib/dom.js`; never assign HTML that came from an issue, an agent or a run.
- The work item is an *issue* everywhere: UI, API, code, ledger.
- Leave unrelated files alone. Report an unrelated failing test instead of fixing it.
- Agents never write to the factory's clone or the ledger. Their only product is a patch. A patch from an ordinary issue that touches `.jaiph/` is refused. Whether a patch may merge without a human is computed by the control plane from the patch text, never taken from an agent.
