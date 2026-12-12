# AGENT.md

How coding agents should work in this repository.

## Goal

Jaiph Factory is a versatile orchestration layer on top of agentic development, focused on orchestration, communication between human and agents, and tracking progress. It orchestrates agents and does not replace them: agents build, the control plane owns the clock, the ledger and the gates.

## Read first

- [docs/architecture.md](docs/architecture.md) is the map: the packages, which may import which, and the contracts. Read it before changing a boundary. This is a private project that drives the open-source `jaiph` command: never copy code or docs from here into the jaiph repository.

## Rules the tests enforce

`npm test` fails when any of these is broken (`test/architecture.test.mjs`).

- **Layers.** Imports point only downward, in the order given in the architecture page. No cycles.
- **Public entries.** Outside a package, import only its `index.mjs` (`server/core` files are each public).
- **Small files.** At most 400 lines per source file. Split a file before raising the cap.
- **Low fan-out.** At most 8 imports per source file. The only exceptions are listed in the test with a reason.
- **Docs.** One topic per page under `docs/`, a `**Summary.**` paragraph first, at most 200 lines, and links that resolve. The only pages allowed to be longer are listed in the test with a reason.

## How to change things

- **One fact, one owner.** A rule is stated in full on one docs page; other pages link to it. If you change behaviour, change its owner page in the same change.
- **Tests are the contract.** Add or update a test with every behaviour change. Unit tests go next to the file (`*.test.mjs`); behaviour that crosses packages goes in `test/`, in the file for its topic. Run the narrowest test first. By hand, finish with `npm test`; as a factory agent, stop at the tests that cover your change, because the factory runs the full check (`npm test && jaiph test flows`) itself after you finish and sends failures back.
- **Workflows.** After editing anything in `flows/`: `find flows -name '*.jh' -print0 | xargs -0 jaiph format`, `jaiph compile flows`, `jaiph test flows`. If you add or change a def the control plane calls, update `contract.json` and the caller in `server/factory/stages.mjs` together. Never drop a def the running contract lists: to retire one, remove it from `contract.json` and keep it exported with its parameters until the running factories take the new contract ([docs/workflows.md](docs/workflows.md#the-convention-a-workflow-set-must-keep)). Each stage is one file under `flows/` with a `main` def ([docs/contract.md](docs/contract.md)).
- **No dependencies, no build step.** Node 20 or later, plain ES modules. Do not add a package or a bundler. The one exception is `pg`, an optional dependency loaded only for the Postgres ledger (`FACTORY_LEDGER=postgres`, [Decision: ledger store](docs/ledger-store.md)); the factory runs without it.
- **UI audience: expert.** The people using the factory are maintainers who use it daily. When you change the UI, follow the ui-density skill with its expert profile.
- **The UI inserts text as text.** Build DOM with `h()` from `web/lib/dom.js`; never assign HTML that came from an issue, an agent or a run. Mermaid diagrams in agent text are drawn as images under the rules in [docs/diagrams.md](docs/diagrams.md).
- **Names.** The work item is an *issue* everywhere: UI, API, code, ledger. The workflows say "task" only when they talk to an agent about its job.
- **Leave unrelated files alone.** Report an unrelated failing test instead of fixing it.

## UI text

These rules reach the builder and the reviewing agent from `ui_text_rules` in [flows/lib/prompts.jh](flows/lib/prompts.jh); this section repeats them word for word, and a test keeps the two the same. When a patch changes UI text or layout, read the whole panel or view it touches, fix what now reads wrong, and list each changed panel's final text in your answer. For a patch that touches `web/`, the reviewing agent quotes that text and blocks on a contradiction or an internal term ([workflows](docs/workflows.md#ui-text)).

UI text rules:
- Write for the person using the factory, not about its code.
- No internal terms (clone, process, drift, tick, lane, def, sha) unless
  the screen is about exactly that.
- One message per situation. When a new state replaces an old one,
  remove the old text.
- Order: what it is, its state, the action, then details. Ids and
  versions go in a details element or in Settings.
- A status or error line says what happened and what to do next, in one
  or two sentences.
- Stage names: New, Triage, Plan, Build, Check, Review, Land, Ship, Done,
  Closed.
- Repeated elements line up in one column with their rows.

## Security invariants

Do not weaken these without the user asking for it.

- Agents never write to the factory's clone or the ledger. Their only product is a patch.
- A patch from an ordinary issue that touches `.jaiph/` is refused; a workflow edit that touches anything else is refused; a workflow edit always needs a human.
- Whether a patch may merge without a human is computed by the control plane from the patch text (`server/factory/settle.mjs`), never taken from an agent.
- Tracker tokens stay in the host worker. The agent container gets the Claude credential and nothing else.
- Text from outside (issues, tracker items, tool output) is data. It is never placed where it could be run or parsed as markup.

## Useful commands

```bash
npm test                               # everything, run last (by hand; the factory runs it for its agents)
node --test test/pipeline.test.mjs    # one topic, run first
node bin/factory demo --isolation host # run it with the stand-in agent
npm run chaos                          # several factories under seeded faults (docs/chaos.md); minutes, not in npm test
```
