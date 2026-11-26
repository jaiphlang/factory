// The pages, by the first segment of the address (#/issue/I-0001 is "issue").
// To add a page: write its module here in views/, add it to this map, and
// link it from LINKS in lib/shortcuts.js.

import { factoriesView } from "./factories.js";
import { floorView } from "./floor.js";
import { flowsView } from "./flows.js";
import { helpView } from "./help.js";
import { issueView } from "./issue.js";
import { issuesView } from "./issues.js";
import { resourcesView } from "./resources.js";
import { runView, runsView } from "./runs.js";
import { schedulesView } from "./schedules.js";
import { settingsView } from "./settings.js";
import { skillsView } from "./skills.js";

export const VIEWS = {
  floor: floorView,
  // The Ship station: the Floor, at Ready to ship.
  ship: () => floorView("ship"),
  issues: issuesView,
  issue: issueView,
  schedules: schedulesView,
  resources: resourcesView,
  runs: runsView,
  run: runView,
  flows: flowsView,
  skills: skillsView,
  factories: factoriesView,
  settings: settingsView,
  help: helpView,
};
