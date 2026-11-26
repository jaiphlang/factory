// An issue's priority decides which waiting issue is triaged or built
// first: very high, high, medium, low, then lowest. Anything missing or
// unknown is medium, so issue files written before priorities existed need
// no change.

export const PRIORITIES = ["very high", "high", "medium", "low", "lowest"];
export const DEFAULT_PRIORITY = "medium";

export const isPriority = (value) => PRIORITIES.includes(value);
export const normalizePriority = (value) => (isPriority(value) ? value : DEFAULT_PRIORITY);

// Audit findings still name a severity so the agent can judge urgency.
// The issue stores only the mapped priority. Unknown labels are empty so
// a load leaves the stored priority alone.
const SEVERITY_TO_PRIORITY = {
  info: "low", low: "low", medium: "medium", high: "high", critical: "high",
};
export const priorityFromSeverity = (severity) => SEVERITY_TO_PRIORITY[String(severity ?? "").toLowerCase()] ?? "";

// The issues in the order the factory takes them: by priority, and within
// one priority in the order given (the sort is stable, so oldest first stays).
export function byPriority(issues) {
  const rank = (issue) => PRIORITIES.indexOf(normalizePriority(issue.priority));
  return [...issues].sort((a, b) => rank(a) - rank(b));
}
