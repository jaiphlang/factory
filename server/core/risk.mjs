// Risk is an integer from 1 (safe) to 10 (needs a human). Older issue files
// and workflows used labels; anything missing or unreadable is the highest
// risk, so it can never skip a gate.

export const MAX_RISK = 10;
const LEGACY = { low: 2, medium: 5, high: 10 };

export function normalizeRisk(risk) {
  const text = String(risk ?? "").trim().toLowerCase();
  if (text in LEGACY) return LEGACY[text];
  const number = /^\d+$/.test(text) ? Number(text) : NaN;
  return number >= 1 && number <= MAX_RISK ? number : MAX_RISK;
}

// The requester's optional hint: a whole number 1-10, never a label or a string.
export function isSuggestedRisk(value) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_RISK;
}
