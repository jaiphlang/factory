// The topic files of the factory. Each exports functions that take the
// factory as their first argument; index.mjs attaches them as methods.

import * as actions from "./actions.mjs";
import * as audits from "./audits.mjs";
import * as clone from "./clone.mjs";
import * as conflicts from "./conflicts.mjs";
import * as connectors from "./connectors.mjs";
import * as delegation from "./delegate.mjs";
import * as descendants from "./descendants.mjs";
import * as factories from "./factories.mjs";
import * as intake from "./intake.mjs";
import * as settle from "./settle.mjs";
import * as settings from "./settings.mjs";
import * as stages from "./stages.mjs";
import * as usage from "./usage.mjs";

export const TOPICS = [actions, audits, clone, conflicts, connectors, delegation, descendants, factories, intake, settle, settings, stages, usage];
