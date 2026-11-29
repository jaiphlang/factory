// The health block of /api/status: what the watchdog sees now, the last
// interventions of the watchdog and the doctor (one sentence each, as in
// Activity), and why nothing runs, and the last
// machine pause the watchdog measured ({ start, minutes, grace_end } or null).

const RECENT = 5;

// How the page shows an intervention, from its sentence; the stored dispatch
// is unchanged. A run stopped over its budget is a warning; everything else,
// the machine's sleep included, is information.
const levelOf = (text) => (/-minute budget, so the factory stopped it/.test(text) ? "warning" : "info");

export function health({ store, factory }) {
  const interventions = store.dispatches()
    .filter((entry) => entry.kind === "watchdog")
    .slice(-RECENT).reverse()
    .map((entry) => ({ at: entry.at, by: entry.by, ...(entry.issue ? { issue: entry.issue } : {}), text: entry.note, level: levelOf(entry.note) }));
  return { findings: factory.symptoms(), interventions, idle: factory.idleReason(), pause: factory.lastPause() };
}
