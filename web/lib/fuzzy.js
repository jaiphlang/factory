// The fuzzy match of the palette. Shared: the browser filters commands with
// it and the server's issue search (server/ledger/search.mjs) ranks ids and
// titles with it, so both sides score alike. It imports nothing, so the
// server can load it (see docs/architecture.md).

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
