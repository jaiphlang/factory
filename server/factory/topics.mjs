// The topic files of the factory. Each exports functions that take the
// factory as their first argument; index.mjs attaches them as methods.
// INTEGRATE_DEF and ARCHIVE_EVERY_MS pass through here so index.mjs stays
// under the import cap.

import * as actions from "./actions.mjs";
import * as afterLinks from "./after-links.mjs";
import * as archive from "./archive.mjs";
import * as assistant from "./assistant.mjs";
import * as audits from "./audits.mjs";
import * as autoUpdate from "./auto-update.mjs";
import * as budget from "./budget.mjs";
import * as cancel from "./cancel.mjs";
import * as chain from "./chain.mjs";
import * as clone from "./clone.mjs";
import * as cloneLocks from "./clone-locks.mjs";
import * as delegation from "./delegate.mjs";
import * as dependents from "./dependents.mjs";
import * as descendants from "./descendants.mjs";
import * as doctor from "./doctor.mjs";
import * as drift from "./drift.mjs";
import * as dropfolder from "./dropfolder.mjs";
import * as factories from "./factories.mjs";
import * as gates from "./gates.mjs";
import * as idle from "./idle.mjs";
import * as integrate from "./integrate.mjs";
import * as integrateSettle from "./integrate-settle.mjs";
import * as intake from "./intake.mjs";
import * as lane from "./schedule/lane.mjs";
import * as needs from "./needs.mjs";
import * as outcomes from "./outcomes.mjs";
import * as parentPolicy from "./parent-policy.mjs";
import * as releaseUpdate from "./release-update.mjs";
import * as remoteLost from "./remote-lost.mjs";
import * as requests from "./requests.mjs";
import * as schedules from "./schedules.mjs";
import * as settle from "./settle.mjs";
import * as settleReview from "./settle-review.mjs";
import * as shutdown from "./shutdown.mjs";
import * as settings from "./settings.mjs";
import * as siblings from "./siblings.mjs";
import * as ship from "./ship.mjs";
import * as slots from "./slots.mjs";
import * as stages from "./stages.mjs";
import * as submit from "./submit.mjs";
import * as tickError from "./tick-error.mjs";
import * as usage from "./usage.mjs";
import * as verdicts from "./verdicts.mjs";
import * as waiting from "./waiting.mjs";
import * as watchdog from "./watchdog.mjs";
import * as workflows from "./workflows.mjs";

export { ARCHIVE_EVERY_MS } from "./archive.mjs";
export { INTEGRATE_DEF } from "./integrate.mjs";

export const TOPICS = [actions, afterLinks, archive, assistant, audits, autoUpdate, budget, cancel, chain, clone, cloneLocks, delegation, dependents, descendants, doctor, drift, dropfolder, factories, gates, idle, integrate, integrateSettle, intake, lane, needs, outcomes, parentPolicy, releaseUpdate, remoteLost, requests, schedules, settle, settleReview, settings, shutdown, siblings, ship, slots, stages, submit, tickError, usage, verdicts, waiting, watchdog, workflows];

// Not a topic: the timer main.mjs runs beside the ticks.
export { hungText, startTickGuard } from "./tick-guard.mjs";
