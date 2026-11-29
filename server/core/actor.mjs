// Who a write is recorded as: the name in issue history, Activity and the
// ledger (docs/accounts.md#attribution is the owner).
//
// A session records its login, an API token its user login or else its token
// name, FACTORY_TOKEN "token" when accounts are on, and "human" otherwise
// (also with no token at all). A name that is one the factory uses for
// itself is recorded as "user:<name>", so a person cannot pass as a step.

// What the factory records for its own work, and the parent factory's person.
export const SYSTEM_ACTORS = new Set([
  "agent", "factory", "doctor", "watchdog", "cron", "startup", "parent", "file", "flows", "api", "sync", "undo", "ship", "integrate",
  "triage", "plan", "build", "check", "review", "land", "merge", "audit", "schedule", "assistant", "system", "budget", "update",
]);
// Names no login may take as they are: the system's, and the two a token records.
const RESERVED = new Set([...SYSTEM_ACTORS, "human", "token"]);

// A login or token name as one safe word: no line breaks, spaces or trailer
// punctuation, at most 64 characters. "" when nothing is left.
export const cleanName = (text) => String(text ?? "").replace(/[^A-Za-z0-9._@-]+/g, "_").replace(/^[_.-]+/, "").slice(0, 64);

// The actor for a login or token name.
export function nameActor(name) {
  const clean = cleanName(name);
  if (!clean) return "unknown";
  return RESERVED.has(clean.toLowerCase()) ? `user:${clean}` : clean;
}

// `principal` is what accounts.identify returns; `accountsOn` whether sign-in is on.
export function actorOf(principal, accountsOn) {
  if (!principal) return "human";
  if (principal.kind === "session") return nameActor(principal.login);
  if (principal.kind === "api") return nameActor(principal.login || principal.name);
  if (principal.kind === "flows") return "flows";
  return principal.kind === "token" && accountsOn ? "token" : "human";
}

// Whether an entry's `by` is a person or a token acting for one, not the factory.
export const isPerson = (by) => Boolean(by) && !SYSTEM_ACTORS.has(by);

// The name for an Approved-by trailer, or "" for the factory and the gates.
// Never more than one word, so a recorded name cannot add a trailer line.
export function approverName(by) {
  if (by === "parent") return "parent factory";
  if (!isPerson(by)) return "";
  // "user:human" keeps its prefix, so it never reads as a token-only factory.
  const name = String(by).replace(/^user:/, "");
  const clean = cleanName(name);
  return /^user:/.test(by) && RESERVED.has(clean.toLowerCase()) ? `user:${clean}` : clean;
}
