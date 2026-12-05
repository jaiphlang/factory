// The hung-tick guard. The watchdog and the doctor run at the end of each
// tick, so a tick that never ends (an await nothing answers) silences them
// too. This timer runs beside the ticks: a tick that is still the same tick
// after TICK_HUNG_MS restarts the factory, which settles what was in flight
// the way any restart does. The step the tick was on is logged, and told in
// Activity after the start.
//
// The time is counted in the guard's own checks, not read from a clock:
// timers do not fire while the machine sleeps, so a sleep in the middle of
// a tick does not count against it.
//
// git in the clone runs synchronously and would block this timer as well;
// it has its own timeout (core/git.mjs), shorter than this one.

export const TICK_HUNG_MS = Number(process.env.FACTORY_TICK_HUNG_MS) > 0 ? Number(process.env.FACTORY_TICK_HUNG_MS) : 15 * 60 * 1000;
const EVERY_MS = 30_000;

// A guard over `factory`: check() is called every `every` ms and returns
// the hung tick once ({ ran, step }), else null.
export function tickGuard(factory, { limit = TICK_HUNG_MS, every = EVERY_MS } = {}) {
  let tick = null;
  let seen = 0;
  let told = false;
  return {
    check() {
      if (!factory.ticking) {
        tick = null;
        seen = 0;
        return null;
      }
      if (factory.tickCount !== tick) {
        tick = factory.tickCount;
        seen = 0;
        return null;
      }
      seen += 1;
      if (told || seen * every < limit) return null;
      told = true;
      return { ran: seen * every, step: factory.tickStep || "doing an unnamed step" };
    },
  };
}

// Runs a guard on a timer and calls onHung once. Returns the function that
// stops it.
export function startTickGuard(factory, { onHung, limit = TICK_HUNG_MS, every = EVERY_MS }) {
  const guard = tickGuard(factory, { limit, every });
  const timer = setInterval(() => {
    const hung = guard.check();
    if (hung) onHung(hung);
  }, every);
  timer.unref?.();
  return () => clearInterval(timer);
}

export function hungText(hung) {
  return `the tick hung for ${Math.round(hung.ran / 60000)} minutes while ${hung.step}`;
}
