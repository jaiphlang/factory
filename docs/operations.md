# Operating the factory

**Summary.** How to run the factory under a supervisor, add a child factory, change the worker image, and restart. Every key and default stays in [configuration](configuration.md).

## Run the factory under a supervisor

1. Have systemd, a container restart policy, or another supervisor start `jaiph-factory start` (or `demo`).
2. Configure the supervisor to start the process again whenever it exits with an error. `Restart=on-failure` in systemd, or `restart: unless-stopped` for a container.

The launcher of `jaiph-factory start` runs the factory in a child process, restarts it, and is the only part that can apply a release update and roll it back ([updating](updating.md#the-release-check)). To run the factory without that launcher, set [`FACTORY_SUPERVISED=1`](configuration.md) and have your supervisor start it again on any error status: 75 (a restart it asked for), 70 (a crash), or any other. Update is then off.

`jaiph-factory start` and `demo` already do this when you run them yourself: they set the variable on a child process and start it again on 75 and after a crash ([crashes and hangs](#crashes-and-hangs)).

## Crashes and hangs

The factory starts again by itself after these, and says why in Activity once it is back ("started again after …"):

- **A crash.** An error nothing caught, in the factory process, stops it as Ctrl-C would and exits with status 70. The launcher starts it again after a pause: 1 s after a factory that ran a minute or more, then 2, 4, 8 and 16 s while it keeps crashing within a minute of starting. The fifth such crash in a row, or a factory that fails within a minute of the launcher's first start (a setting to fix, with its error on the terminal), ends the launcher with the factory's status. The process killed by the system (out of memory, say) counts as a crash.
- **A tick that hangs.** The watchdog and Dr. Watson run at the end of each tick, so a tick that never ends would silence them. A guard beside the ticks restarts the factory when one tick has run for 15 minutes ([`FACTORY_TICK_HUNG_MS`](configuration.md)), and the log and Activity name the step it hung on. Time the machine slept is not counted.
- **A git that hangs.** Every git command the factory runs in its clone is killed after 10 minutes ([`FACTORY_GIT_TIMEOUT_MS`](configuration.md)), and that tick fails with "git <command> took longer than … and was stopped". Cloning at the first start has no limit.
- **A worker left running.** A factory killed outright cannot stop its host worker (`jaiph serve`), which would go on running the runs it had while the next start runs them again. At start, before its own workers come up, the factory stops every `jaiph serve` on its state directory, and what each one started (SIGTERM, then SIGKILL after five seconds), and logs their pids. Agent containers left by an earlier process are adopted or stopped as before ([isolation](isolation.md)).
- **A lock left in the clone.** A git killed mid-write leaves `.git/index.lock` (or `HEAD.lock`, or the branch's lock) behind, and every later write fails on it. At start the factory removes any such lock. While it runs, it removes one older than two minutes when no run that writes the clone is in flight, with a line in Activity by `watchdog`. The factory's own git takes no optional lock (`GIT_OPTIONAL_LOCKS=0`), so a read never blocks a write.

Runs cut off by any of these go back in line on the next start, as after any restart ([the pipeline](pipeline.md)).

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

## A SIGTERM nobody sent

**Not solved.** On 2026-11-28 a draining agent `jaiph serve` and an Integrate check each received a SIGTERM that no log explained. The cause was not reproduced. Node cannot report who sent a signal, so every place that signals a process now logs a `kill-trace:` line (caller, its own pid, parent and group, the target pid or group, the signal), and each receiver logs its own pid, parent and group:

- The factory log has the `kill-trace:` lines from `worker.stop`, the container retire (`docker stop`), the tunnel and `docker rm -f`, a `started: serve pid=…` line for each serve, and `exited on SIGTERM` when a serve dies on a signal.
- The check output has the `factory: check killed by a signal` line (I-0408): the check shell's pid, group and parent.
- Test helpers (`test/kill.mjs`) print the same line to stderr.

To trace a SIGTERM, take the receiver's pid from its line and search for that pid in the `kill-trace:` lines. A match names the sender. No match means the sender is outside the factory's code.

Suspects, none proven:

1. **`docker stop` of a retiring agent container.** It signals the container's main process, the serve; a draining serve stops listening on it. Known: [I-0385](isolation.md) stopped the old container while it still held runs, which fits the serve; that is fixed, so a retire is a suspect only if a container still held a run. A container an earlier factory process left up is now adopted when it holds a run, and stopped only when it holds none (`adoptOrphans`).
2. **A test that signals a pid or group it did not start.** The restart, launcher-ctl and remote-worker tests signal launchers and tunnels, and the end-to-end cleanup (`reap`) kills by command line. Known: they signal only pids they spawned or processes whose command line names their own scratch directory. Not ruled out: a pid reused after exit, or a group shared with a check that ran at the same time.
3. **`jaiph run` cancel or a second signal to the serve.** `worker.stop` sends a second SIGTERM after 3 s, which makes the serve cancel its runs. Known: this explains a check killed while the factory stops or restarts; it does not explain a kill with no stop in the log.

The next occurrence should be traced from the logs and recorded here; a new issue fixes the cause once it is named.
