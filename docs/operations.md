# Operating the factory

**Summary.** How to run the factory under a supervisor, add a child factory, change the worker image, and restart. Every key and default stays in [configuration](configuration.md).

## Run the factory under a supervisor

1. Have systemd, a container restart policy, or another supervisor start `jaiph-factory start` (or `demo`).
2. Set [`FACTORY_SUPERVISED=1`](configuration.md) in that process's environment so the factory itself does not wrap a child launcher.
3. Configure the supervisor to start the process again when it exits with status 75.

`jaiph-factory start` and `demo` already do this when you run them yourself: they set the variable on a child process and start it again on 75.

On a laptop, keep the machine awake while it runs (`caffeinate -i jaiph-factory start` on macOS). Sleep is not a stall ([watchdog](watchdog.md#when-the-machine-sleeps)).

## Add a child factory

Experimental. Keys: [`children`](configuration.md). Why the token is named as `token_env`: [child tokens](factories.md#child-tokens).

1. Start the child factory (`jaiph-factory init` then `start` in its repository). Copy its [UI token](configuration.md#the-ui-token) from its state directory (or `FACTORY_TOKEN`).
2. On this factory, either:
   - Factories tab → Add a child: id, URL, token. The token stays in the ledger, not in `factory.json`.
   - Or add a `children` entry in `factory.json` with `token_env` set to the name of an environment variable that holds the token, and set that variable in this factory's environment. An inline `token` in the file is refused.
3. The child's `id` must be unique (lowercase letters, digits, `-`, `_`). Its `url` is `http` or `https` with no credentials. A child cannot be this factory.
4. To show this factory under a parent, set [`parent`](configuration.md) the same way. To delegate an issue: [the pipeline](pipeline.md#delegating-to-a-child-factory).

## Change the worker image

1. Build or load the image on the machine. The factory never pulls a custom image ([isolation](isolation.md#the-worker-image)).
2. Set [`worker_image`](configuration.md) in Settings (or `FACTORY_WORKER_IMAGE` if `worker_image` is unset). One image reference: letters, digits, `.`, `_`, `/`, `:`, `@`, `-`, starting with a letter or digit.
3. [Restart](#restart-the-factory). The new image is chosen at start; Settings shows the image in use until then.

## Restart the factory

Settings offers Restart when a saved change waits for one (the worker image). A ship does not restart unless the repository's `ship` flow runs a restart.

1. Press Restart in Settings, or have the `ship` flow run a restart.
2. The factory records it in Activity, stops as on Ctrl-C, and exits with status 75.
3. Runs in flight are cut off and their stages go back in line on the next start ([the pipeline](pipeline.md)).
4. `jaiph-factory start` and `demo`, or a supervisor with [`FACTORY_SUPERVISED=1`](configuration.md), start it again on 75, with the same environment, so a credential from the original start is still there. A release update that is not healthy in time is rolled back by that launcher; see [Rollback](updating.md#rollback). Without either, the restart is refused and Settings says to restart the factory yourself.

The workflows run from the clone and change when a patch lands. The factory's own code (`server/`, `web/`, `docker/`, `contract.json`, `bin/`) runs from your checkout and changes only after a ship and a restart. When the factory runs from the checkout it works on, it records the commit it started from, and `code` in `/api/status` lists the clone's commits on those paths that this process does not have (`server/factory/drift.mjs`). Settings shows the commit each half runs under Where agents run ("Running code 3ca1ce3 · workflows fb4b194"); once a ship brings your checkout factory code this process does not run, Ready to ship on the Floor says to restart. Nothing pulls or restarts by itself: [Ship](checking-and-landing.md#where-the-work-lands) does, when you press it or a schedule fires, and a restart happens only if that flow runs one.

## Startup errors

1. Read the one-sentence banner. The raw text is behind Details ([plain error messages](pipeline.md#plain-error-messages)).
2. If it names a missing flow env grant: add that key to the worker grants, or remove the `use` from the flow.
3. If the same error repeats, one issue is opened; do not expect a second.
4. If a worker cannot start, the UI is still up. A worker whose workflows do not load serves the last ones that did (a local worker with none serves the shipped ones, for the host defs only), and otherwise the banner says what waits. A schedule whose def the served workflows lack, or defs that cannot be read, are then logged, not fatal; with every worker healthy, defs that cannot be read stop the start with one sentence, after stopping the workers it started. See [when the workflows do not load](pipeline.md#when-the-workflows-do-not-load).
