// Five-field cron expressions (minute hour day-of-month month day-of-week),
// evaluated in an IANA time zone ("UTC", "Europe/Warsaw"), or in the
// process's local time zone when none is given. Supports "*", lists,
// ranges, and steps. Day-of-week 0 and 7 are both Sunday. When both day
// fields are restricted, a date matches when either does, as in classic
// cron. Across a daylight-saving change, a wall-clock minute that does not
// exist never matches and one that happens twice matches twice.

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

const formatters = new Map();

function formatterFor(timeZone) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short",
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

// Throws unless `timeZone` is a time zone name this runtime knows; the
// message starts with `label`.
export function checkTimeZone(timeZone, label = "") {
  if (typeof timeZone !== "string" || !timeZone.trim()) throw new Error(`${label}time zone must be a name like UTC or Europe/Warsaw`);
  try {
    formatterFor(timeZone);
  } catch {
    throw new Error(`${label}unknown time zone "${timeZone}": use an IANA name like UTC or Europe/Warsaw`);
  }
}

// `{ timezone }` for a schedule that names one (checked), `{}` for none.
export function zoneField(timeZone, label = "") {
  if (timeZone === undefined) return {};
  checkTimeZone(timeZone, label);
  return { timezone: timeZone };
}

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// The wall clock at `date` in `timeZone` (local time when none).
function wallClock(date, timeZone) {
  if (!timeZone) {
    return { minute: date.getMinutes(), hour: date.getHours(), day: date.getDate(), month: date.getMonth() + 1, weekday: date.getDay() };
  }
  const parts = Object.fromEntries(formatterFor(timeZone).formatToParts(date).map((part) => [part.type, part.value]));
  return { minute: Number(parts.minute), hour: Number(parts.hour), day: Number(parts.day), month: Number(parts.month), weekday: WEEKDAYS[parts.weekday] };
}

function dayMatches(cron, clock) {
  if (!cron.month.has(clock.month)) return false;
  const dom = cron.dayOfMonth.has(clock.day);
  const dow = cron.dayOfWeek.has(clock.weekday);
  if (cron.domRestricted && cron.dowRestricted) return dom || dow;
  return dom && dow;
}

export function cronMatches(cron, date, timeZone) {
  const clock = wallClock(date, timeZone);
  return cron.minute.has(clock.minute) && cron.hour.has(clock.hour) && dayMatches(cron, clock);
}

const MINUTE = 60 * 1000;

// First matching minute strictly after `after`, or null when none exists in
// the next four years (for example "0 0 31 2 *"). It walks real minutes and
// reads the wall clock at each, so a daylight-saving change cannot make it
// skip a match: a day that does not match jumps to two hours before its
// midnight (no zone shifts by more), then an hour at a time.
export function nextRun(expression, after = new Date(), timeZone = undefined) {
  const cron = typeof expression === "string" ? parseCron(expression) : expression;
  const start = new Date(after.getTime());
  start.setSeconds(0, 0);
  let at = start.getTime() + MINUTE;
  const limit = after.getTime() + 4 * 366 * 24 * 3600 * 1000;
  while (at < limit) {
    const clock = wallClock(new Date(at), timeZone);
    const toHour = 60 - clock.minute;
    if (!dayMatches(cron, clock)) at += Math.max(24 * 60 - (clock.hour * 60 + clock.minute) - 120, toHour) * MINUTE;
    else if (!cron.hour.has(clock.hour)) at += toHour * MINUTE;
    else if (!cron.minute.has(clock.minute)) at += MINUTE;
    else return new Date(at);
  }
  return null;
}
