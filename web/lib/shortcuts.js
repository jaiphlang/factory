// The keyboard layer, as pure functions. A command is
// { id, label, keys, when, run }: `keys` is one key ("?"), a chord of two
// (["g", "i"]), or "mod+k" for Ctrl or Cmd. `when` (optional) says whether
// the command is available right now.

export const CHORD_TIMEOUT_MS = 1000;

const TYPING = new Set(["INPUT", "TEXTAREA", "SELECT"]);

export function isTyping(target) {
  return Boolean(target) && (TYPING.has(target.tagName) || target.isContentEditable === true);
}

const sequence = (command) => [command.keys].flat();
const available = (command) => !command.when || command.when();

// Matches one keydown against the commands.
// `state` is { pending: { key, at } | null }; pass the returned state back in.
// Returns { command, state, handled }: `command` is what to run, `handled`
// says whether the caller should preventDefault.
export function matchKey(commands, event, state = { pending: null }, now = Date.now()) {
  const idle = { command: null, state: { pending: null }, handled: false };
  if (event.key === "Shift" || event.key === "Control" || event.key === "Meta" || event.key === "Alt") return { ...idle, state };
  if (isTyping(event.target) && event.key !== "Escape" && !((event.ctrlKey || event.metaKey) && event.key === "Enter")) return idle;
  const live = commands.filter(available);

  if (event.ctrlKey || event.metaKey) {
    if (event.altKey || (event.shiftKey && event.key.startsWith("Arrow"))) return idle;
    const command = live.find((item) => sequence(item).length === 1 && sequence(item)[0] === `mod+${event.key.toLowerCase()}`);
    return command ? { command, state: idle.state, handled: true } : idle;
  }
  if (event.altKey) return idle;

  const key = event.key;
  if (state.pending && now - state.pending.at <= CHORD_TIMEOUT_MS) {
    const command = live.find((item) => sequence(item).length === 2 && sequence(item)[0] === state.pending.key && sequence(item)[1] === key);
    if (command) return { command, state: idle.state, handled: true };
  }
  const single = live.find((item) => sequence(item).length === 1 && sequence(item)[0] === key);
  if (single) return { command: single, state: idle.state, handled: true };
  if (live.some((item) => sequence(item).length === 2 && sequence(item)[0] === key)) {
    return { command: null, state: { pending: { key, at: now } }, handled: true };
  }
  return idle;
}

// The first key of a chord that is still waiting for its second ("f" or "g"),
// or "" when none is pending or it has expired.
export function pendingScope(state, now = Date.now()) {
  const pending = state?.pending;
  return pending && now - pending.at <= CHORD_TIMEOUT_MS ? pending.key : "";
}

// The part after "mod+": a letter in capitals, a named key as "Enter".
const ARROWS = { arrowleft: "←", arrowright: "→" };
const named = (name) => (ARROWS[name] ?? (name.length === 1 ? name.toUpperCase() : name[0].toUpperCase() + name.slice(1)));

// One mod key for a label: readable ("Ctrl K", "⌘ Enter") or compact for a
// button chip ("⌃K", "⌘↵") — Enter becomes ↵, no space between mod and key.
function modLabel(part, mac, compact) {
  if (compact) return `${mac ? "⌘" : "⌃"}${part.toLowerCase() === "enter" ? "↵" : named(part)}`;
  return `${mac ? "⌘" : "Ctrl"} ${named(part)}`;
}

// How the keys read to a person: "g i", "Ctrl K". Pass compact for in-button chips.
export function keyLabel(command, mac = false, compact = false) {
  return sequence(command).map((key) => (key.startsWith("mod+") ? modLabel(key.slice(4), mac, compact) : key === "Escape" ? "Esc" : key)).join(" ");
}

export const isMac = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");

// The label of the command with this id, or null when there is none.
// Pass compact for the glyph string painted on a button (titles stay readable).
export function hintFor(commands, id, mac = false, compact = false) {
  const command = commands.find((item) => item.id === id);
  return command ? keyLabel(command, mac, compact) : null;
}

// The same for aria-keyshortcuts, which can name one key but not a chord:
// "Control+K Meta+K", "?". Null for a chord or an unknown id.
export function ariaKeys(commands, id) {
  const command = commands.find((item) => item.id === id);
  if (!command || sequence(command).length !== 1) return null;
  const [key] = sequence(command);
  if (!key.startsWith("mod+")) return key;
  const part = key.slice(4);
  const letter = part.startsWith("arrow") ? `Arrow${part.slice(5)[0].toUpperCase()}${part.slice(6)}` : named(part);
  return `Control+${letter} Meta+${letter}`;
}

// Subsequence match, case-insensitive. Null when `query` is not in `text`;
// otherwise a score, higher is better: runs of consecutive letters and
// matches at the start of a word count most, shorter text wins ties.
export function fuzzyScore(query, text) {
  const needle = query.trim().toLowerCase();
  const hay = text.toLowerCase();
  if (!needle) return 0;
  let score = 0;
  let at = -1;
  let run = 0;
  for (const letter of needle) {
    const found = hay.indexOf(letter, at + 1);
    if (found === -1) return null;
    run = found === at + 1 ? run + 1 : 0;
    const wordStart = found === 0 || /[^a-z0-9]/.test(hay[found - 1]);
    score += 1 + run * 2 + (wordStart ? 3 : 0);
    at = found;
  }
  return score - hay.length / 100;
}

// Items ({ text, ... }) that match the query, best first; ties keep their order.
export function filterItems(items, query) {
  if (!query.trim()) return [...items];
  return items
    .map((item, index) => ({ item, index, score: fuzzyScore(query, item.text) }))
    .filter((entry) => entry.score !== null)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.item);
}

// The top navigation: [route, label].
export const LINKS = [
  ["floor", "Floor"],
  ["issues", "Issues"],
  ["schedules", "Schedules"],
  ["runs", "Runs"],
  ["flows", "Flows"],
  ["skills", "Skills"],
  ["settings", "Settings"],
  ["help", "Help"],
];
// The go-to letter of each page (`g` then the letter); each sits inside its label.
export const GO_KEYS = { floor: "f", issues: "i", schedules: "s", runs: "r", flows: "l", skills: "k", settings: "e", help: "h" };

// The chord letter of each pipeline station (`f` then the letter); each sits inside its label.
export const STATION_KEYS = { inbox: "i", triage: "t", plan: "p", build: "b", merge: "m", review: "v", land: "l", done: "d", closed: "c" };

// Splits a label around the first occurrence of `key`: [before, letter, after].
export function underlineKey(label, key) {
  const at = label.toLowerCase().indexOf(key);
  return at < 0 ? [label, "", ""] : [label.slice(0, at), label[at], label.slice(at + 1)];
}

// The ids either side of `id` in the issues list order; null at the ends (no wrap) or when there is nothing to move to.
export function neighbourIssue(ids, id, step) {
  const at = (ids ?? []).indexOf(id);
  return at < 0 ? null : ids[at + step] ?? null;
}
