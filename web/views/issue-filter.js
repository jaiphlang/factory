// Sort and text filter of the issue list. Both work on the issues already
// loaded for the tab, in the browser.

import { fuzzyScore } from "../lib/fuzzy.js";

// Id and title match like the palette; the longer texts must contain the words.
export function matchesText(issue, query) {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  if (fuzzyScore(needle, issue.id ?? "") !== null || fuzzyScore(needle, issue.title ?? "") !== null) return true;
  return [issue.summary, issue.body].some((text) => typeof text === "string" && text.toLowerCase().includes(needle));
}

// Newest first unless `direction` is "asc"; the filter keeps the rest.
export function arrange(issues, query, direction) {
  const sign = direction === "asc" ? 1 : -1;
  return issues
    .filter((issue) => matchesText(issue, query))
    .sort((a, b) => sign * String(a.created_at).localeCompare(String(b.created_at)));
}
