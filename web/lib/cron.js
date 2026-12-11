// The cron builder's logic, with no DOM: five-field cron to and from a small
// model (a preset, a time, days), a plain-English description, and the next
// run times. The server checks every cron again when it saves.

export const PRESETS = ["hourly", "daily", "weekdays", "weekly", "monthly"];
export const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const LONG_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

const whole = (text, min, max) => /^\d+$/.test(text) && Number(text) >= min && Number(text) <= max;

// The values one field accepts, or null when it is not valid.
function expand(text, [min, max]) {
  const values = new Set();
  for (const part of text.split(",")) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match || (match[2] !== undefined && Number(match[2]) < 1)) return null;
    let [from, to] = [min, max];
    if (match[1] !== "*") {
      const [low, high] = match[1].split("-");
      if (!whole(low, min, max) || (high !== undefined && !whole(high, min, max))) return null;
      from = Number(low);
      to = high === undefined ? (match[2] === undefined ? from : max) : Number(high);
    }
    if (from > to) return null;
    for (let value = from; value <= to; value += Number(match[2] ?? 1)) values.add(value);
  }
  return values;
}

// The five fields as sets, or null when the text is not a valid cron.
export function fields(text) {
  const parts = String(text).trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const sets = parts.map((part, index) => expand(part, RANGES[index]));
  if (sets.some((set) => set === null)) return null;
  if (sets[4].has(7)) sets[4].add(0);
  return { sets, parts };
}

export const buildCron = ({ preset, minute = 0, hour = 0, days = [1], dom = 1 }) => ({
  hourly: `${minute} * * * *`,
  daily: `${minute} ${hour} * * *`,
  weekdays: `${minute} ${hour} * * 1-5`,
  weekly: `${minute} ${hour} * * ${[...new Set(days)].sort((a, b) => a - b).join(",") || 1}`,
  monthly: `${minute} ${hour} ${dom} * *`,
})[preset];

// The model a cron fits, or null when no preset expresses it exactly.
export function parseModel(text) {
  const parsed = fields(text);
  if (!parsed) return null;
  const [minute, hour, dom, month, dow] = parsed.parts;
  const time = whole(minute, 0, 59) && whole(hour, 0, 23) ? { minute: Number(minute), hour: Number(hour) } : null;
  if (!whole(minute, 0, 59) || month !== "*") return null;
  if (hour === "*" && dom === "*" && dow === "*") return { preset: "hourly", minute: Number(minute), hour: 0, days: [1], dom: 1 };
  if (!time) return null;
  const base = { ...time, days: [1], dom: 1 };
  if (dom === "*" && dow === "*") return { ...base, preset: "daily" };
  if (dom !== "*" && dow === "*") return whole(dom, 1, 31) ? { ...base, preset: "monthly", dom: Number(dom) } : null;
  if (dom !== "*" || /[*/]/.test(dow)) return null;
  const days = [...parsed.sets[4]].filter((day) => day < 7).sort((a, b) => a - b);
  if (days.join() === "1,2,3,4,5") return { ...base, preset: "weekdays" };
  return days.length === 7 ? { ...base, preset: "daily" } : { ...base, preset: "weekly", days };
}

const pad = (value) => String(value).padStart(2, "0");
const ordinal = (n) => `${n}${[11, 12, 13].includes(n % 100) ? "th" : ({ 1: "st", 2: "nd", 3: "rd" })[n % 10] ?? "th"}`;

export function describe(text) {
  const model = parseModel(text);
  if (!model) return fields(text) ? "Custom schedule" : "Not a valid cron";
  const at = `${pad(model.hour)}:${pad(model.minute)}`;
  if (model.preset === "hourly") return model.minute === 0 ? "Every hour, on the hour" : `Every hour, at minute ${model.minute}`;
  if (model.preset === "daily") return `Every day at ${at}`;
  if (model.preset === "weekdays") return `Every weekday at ${at}`;
  if (model.preset === "weekly") return `Every ${model.days.map((day) => LONG_DAYS[day]).join(", ")} at ${at}`;
  return `On the ${ordinal(model.dom)} of every month at ${at}`;
}

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// A formatter for `timeZone`, or null when there is none or it is unknown.
function zoneFormatter(timeZone) {
  if (!timeZone) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" });
  } catch {
    return null;
  }
}

// Whether `timeZone` is a time zone name this browser knows.
export const knownZone = (timeZone) => Boolean(zoneFormatter(timeZone));

// The time zone names this browser knows, for suggestions.
export function zoneNames() {
  try {
    return Intl.supportedValuesOf("timeZone");
  } catch {
    return ["UTC"];
  }
}

// The next `count` minutes after `from` the cron matches, in `timeZone`
// (an IANA name) or local time. As on the server (server/core/cron.mjs), it
// walks real minutes and reads the wall clock, so a daylight-saving change
// never skips a match. Both day fields restricted: either may match.
export function nextRuns(text, count = 3, from = new Date(), timeZone = "") {
  const parsed = fields(text);
  if (!parsed) return [];
  const [minute, hour, dom, month, dow] = parsed.sets;
  const both = parsed.parts[2] !== "*" && parsed.parts[4] !== "*";
  const zone = zoneFormatter(timeZone);
  const clock = (at) => {
    if (!zone) return { minute: at.getMinutes(), hour: at.getHours(), day: at.getDate(), month: at.getMonth() + 1, weekday: at.getDay() };
    const parts = Object.fromEntries(zone.formatToParts(at).map((part) => [part.type, part.value]));
    return { minute: Number(parts.minute), hour: Number(parts.hour), day: Number(parts.day), month: Number(parts.month), weekday: WEEKDAYS[parts.weekday] };
  };
  const out = [];
  const start = new Date(from.getTime());
  start.setSeconds(0, 0);
  let at = start.getTime() + 60_000;
  const limit = from.getTime() + 4 * 366 * 24 * 3600 * 1000;
  while (out.length < count && at < limit) {
    const now = clock(new Date(at));
    const day = both ? dom.has(now.day) || dow.has(now.weekday) : dom.has(now.day) && dow.has(now.weekday);
    const toHour = 60 - now.minute;
    if (!month.has(now.month) || !day) at += Math.max(24 * 60 - (now.hour * 60 + now.minute) - 120, toHour) * 60_000;
    else if (!hour.has(now.hour)) at += toHour * 60_000;
    else if (!minute.has(now.minute)) at += 60_000;
    else {
      out.push(new Date(at));
      at += 60_000;
    }
  }
  return out;
}
