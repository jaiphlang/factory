// Machine sleep, for the watchdog. On a laptop the factory stops while the
// machine sleeps, and so do its runs; their journals then look silent for
// as long as the machine slept. The tick gives the watchdog a wall-clock
// and a monotonic reading; a gap between two ticks over pauseThreshold is a
// pause. The watchdog checks no stall until the grace period after it has
// passed, then counts a run's silence from there, and moves stage
// deadlines and its other timers on by the pause.
//
// The pauses are kept in memory only: after a restart none is known.

// A gap between two ticks is a pause above three tick intervals, and never
// under two minutes, so a slow tick is not one.
const MIN_PAUSE_MS = 120_000;
const KEPT = 20;

export const pauseThreshold = (tickMs = 5000) => Math.max(3 * tickMs, MIN_PAUSE_MS);

// How long the machine was paused between two readings ({ wall, mono } in
// milliseconds), or 0. The monotonic clock does not advance while macOS
// sleeps, and not when the wall clock jumps: then the time it did not count
// is the pause. Where it ran on through the gap, the whole gap is.
export function measurePause(last, now, tickMs) {
  if (!last) return 0;
  const wall = now.wall - last.wall;
  const threshold = pauseThreshold(tickMs);
  if (!(wall > threshold)) return 0;
  const uncounted = wall - (now.mono - last.mono);
  return uncounted > threshold ? uncounted : wall;
}

// Notes this tick's readings; a pause since the last one is recorded and
// returned ({ start, ms, end, grace_end } in wall milliseconds), else null.
export function notePause(state, now, mono, { tickMs, graceMs }) {
  const ms = measurePause(state.tick, { wall: now, mono }, tickMs);
  state.tick = { wall: now, mono };
  if (!ms) return null;
  const pause = { start: now - ms, ms, end: now, grace_end: now + graceMs };
  state.pauses = [...(state.pauses ?? []), pause].slice(-KEPT);
  return pause;
}

// Whether `now` falls within a pause's grace period.
export const inGrace = (pauses = [], now) => pauses.some((pause) => now >= pause.start && now < pause.grace_end);

// When stall checks last resumed: the end of the latest grace period that
// has passed by `now`, or -Infinity.
export const resumedAt = (pauses = [], now) => Math.max(-Infinity, ...pauses.map((pause) => pause.grace_end).filter((end) => end <= now));

// How much of [from, to] the pauses cover. Overlapping pauses count once.
export function pausedWithin(pauses = [], from, to) {
  const spans = pauses
    .map((pause) => [Math.max(from, pause.start), Math.min(to, pause.end)])
    .filter(([start, end]) => end > start)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let reached = -Infinity;
  for (const [start, end] of spans) {
    if (end <= reached) continue;
    total += end - Math.max(start, reached);
    reached = end;
  }
  return total;
}

// The last pause, for /api/status: when it began, how long it lasted and
// when stall checks resumed, or null when none is known since the start.
export function describePause(pauses = []) {
  const pause = pauses.at(-1);
  if (!pause) return null;
  const iso = (ms) => new Date(ms).toISOString();
  return { start: iso(pause.start), minutes: Math.max(1, Math.round(pause.ms / 60000)), grace_end: iso(pause.grace_end) };
}
