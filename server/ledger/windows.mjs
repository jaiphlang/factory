// How much of the ledger's logs the store holds in memory
// (docs/ledger-store.md); the whole logs stay in the backend (logRows).

// How many rows before the start rowsSince also reads.
const STRAGGLERS = 50;

// The dispatch log is held from the last day, and at least this many rows:
// the budget counts a day, Activity and health show the last few hundred.
export const KEEP_ROWS = 500;
const DAY_MS = 24 * 3600 * 1000;

// The history log's newest rows, for Activity (http/control.mjs). Each
// issue's own history is on the issue, or read back for a closed one.
export const KEEP_HISTORY = 1000;

export function recentRows(rows, now = Date.now()) {
  let start = Math.max(0, rows.length - KEEP_ROWS);
  while (start > 0 && Date.parse(rows[start - 1].at) >= now - DAY_MS - STRAGGLERS * 1000) start -= 1;
  return rows.slice(start);
}

// The rows written at or after `sinceMs`, oldest first. The log is appended
// in time order, so the start is found by halving; rows just before it are
// checked too, for one a clock change wrote out of order.
export function rowsSince(rows, sinceMs) {
  const at = (index) => Date.parse(rows[index].at);
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (at(middle) >= sinceMs) high = middle;
    else low = middle + 1;
  }
  const inWindow = (entry) => Date.parse(entry.at) >= sinceMs;
  return [...rows.slice(Math.max(0, low - STRAGGLERS), low).filter(inWindow), ...rows.slice(low).filter(inWindow)];
}
