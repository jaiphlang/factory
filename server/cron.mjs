// Five-field cron expressions (minute hour day-of-month month day-of-week),
// evaluated in the process's local time zone. Supports "*", lists, ranges,
// and steps. Day-of-week 0 and 7 are both Sunday. When both day fields are
// restricted, a date matches when either does, as in classic cron.

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
];

function parseField(text, { name, min, max }) {
  const values = new Set();
  for (const part of text.split(",")) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) throw new Error(`invalid ${name} field: "${text}"`);
    const step = match[2] === undefined ? 1 : Number(match[2]);
    if (step < 1) throw new Error(`invalid step in ${name} field: "${text}"`);
    let from = min;
    let to = max;
    if (match[1] !== "*") {
      const [low, high] = match[1].split("-").map(Number);
      from = low;
      to = high === undefined ? (match[2] === undefined ? low : max) : high;
    }
    if (from < min || to > max || from > to) {
      throw new Error(`${name} field out of range (${min}-${max}): "${text}"`);
    }
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}

export function parseCron(expression) {
  const parts = String(expression).trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`cron expression needs 5 fields, got ${parts.length}: "${expression}"`);
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts.map((part, index) =>
    parseField(part, FIELDS[index]),
  );
  if (dayOfWeek.has(7)) dayOfWeek.add(0);
  return {
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek,
    domRestricted: parts[2] !== "*",
    dowRestricted: parts[4] !== "*",
  };
}

export function cronMatches(cron, date) {
  if (!cron.minute.has(date.getMinutes())) return false;
  if (!cron.hour.has(date.getHours())) return false;
  if (!cron.month.has(date.getMonth() + 1)) return false;
  const dom = cron.dayOfMonth.has(date.getDate());
  const dow = cron.dayOfWeek.has(date.getDay());
  if (cron.domRestricted && cron.dowRestricted) return dom || dow;
  return dom && dow;
}

// First matching minute strictly after `after`, or null when none exists in
// the next four years (for example "0 0 31 2 *").
export function nextRun(expression, after = new Date()) {
  const cron = typeof expression === "string" ? parseCron(expression) : expression;
  const candidate = new Date(after.getTime());
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);
  const limit = after.getTime() + 4 * 366 * 24 * 3600 * 1000;
  while (candidate.getTime() < limit) {
    if (!cron.month.has(candidate.getMonth() + 1)) {
      candidate.setMonth(candidate.getMonth() + 1, 1);
      candidate.setHours(0, 0, 0, 0);
    } else if (!cronMatches(cron, dayProbe(cron, candidate))) {
      candidate.setDate(candidate.getDate() + 1);
      candidate.setHours(0, 0, 0, 0);
    } else if (!cron.hour.has(candidate.getHours())) {
      candidate.setHours(candidate.getHours() + 1, 0, 0, 0);
    } else if (!cron.minute.has(candidate.getMinutes())) {
      candidate.setMinutes(candidate.getMinutes() + 1);
    } else {
      return candidate;
    }
  }
  return null;
}

// A copy of `date` moved to a minute and hour the cron accepts, so that
// cronMatches() answers only the "is this day acceptable" question.
function dayProbe(cron, date) {
  const probe = new Date(date.getTime());
  probe.setHours([...cron.hour][0], [...cron.minute][0], 0, 0);
  return probe;
}
