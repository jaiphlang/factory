// A local serve that alone holds some env values: the ship run's ship_env,
// or a host schedule's env. It is started on first use and replaced when
// the values change. Its runs are kept under state/ship-runs, not in the
// runs directory agents can read (docs/schedules.md#per-schedule-environment).

import { mkdirSync } from "node:fs";

import { shipRunsDir } from "../core/ship-env.mjs";
import { Worker } from "./worker.mjs";

// Returns { worker, replaced }: the serve for `grants` (a key to value map),
// started, and the one it took the place of, already stopped, or null.
export async function holdWorker(config, log, current, grants) {
  const replaced = current && JSON.stringify(current.shipGrants) !== JSON.stringify(grants) ? current : null;
  if (replaced) await replaced.stop();
  let worker = replaced ? null : current;
  if (!worker) {
    worker = new Worker(config, "host", log);
    worker.shipGrants = grants;
  }
  if (!worker.running) {
    mkdirSync(shipRunsDir(config.stateDir), { recursive: true });
    await worker.start();
  }
  return { worker, replaced };
}
