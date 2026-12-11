// Safety is an integer from 1 (needs a human) to 10 (safe to land unread).
// It replaced risk, on the reverse scale: safety = 11 - risk. Anything
// missing or unreadable is the lowest safety, so it can never skip a gate.

export const MAX_SAFETY = 10;
// Older issue files and workflows rated risk, some with labels.
const LEGACY_RISK = { low: 2, medium: 5, high: 10 };

const wholeIn = (text, low, high) => {
  const number = /^\d+$/.test(text) ? Number(text) : NaN;
  return number >= low && number <= high ? number : null;
};

export function normalizeSafety(safety) {
  return wholeIn(String(safety ?? "").trim(), 1, MAX_SAFETY) ?? 1;
}

// The safety an older risk rating stands for; an unreadable risk is 1.
export function safetyFromRisk(risk) {
  const text = String(risk ?? "").trim().toLowerCase();
  const number = text in LEGACY_RISK ? LEGACY_RISK[text] : wholeIn(text, 1, 10);
  return number === null ? 1 : 11 - number;
}

// A rating from a workflow answer or an issue: `safety`, or else the
// `risk` older workflows still send (one release reads both).
export function readSafety(record) {
  if (record && record.safety !== undefined && record.safety !== "") return normalizeSafety(record.safety);
  if (record && record.risk !== undefined && record.risk !== "") return safetyFromRisk(record.risk);
  return 1;
}

// The requester's optional hint: a whole number 1-10, never a label or a string.
export function isSuggestedSafety(value) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_SAFETY;
}
