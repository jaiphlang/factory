// Builds that would touch the same files wait. A build does not start
// while its plan names a file that a running build's plan names, or that
// an approved patch not landed yet changes: the later patch would conflict
// with it, and Integrate would have to resolve that. It waits only while
// that other work is in flight; nothing else is held.

// A path a plan names: a file in backticks, or a path with a directory
// ("server/factory/slots.mjs"). A bare word with a dot ("README.md") outside
// backticks is not taken as a path, so prose does not hold builds.
const QUOTED = /`([^`\s]+\.[A-Za-z0-9]{1,10})`/g;
const DIRECTORY = /(?:^|[\s("'[])((?:\.?[\w@+-][\w@.+-]*\/)+[\w@+-][\w@.+-]*\.[A-Za-z0-9]{1,10})(?=$|[\s)"',.;:!?\]])/gm;

const clean = (path) => path.replace(/^\.\//, "").replace(/[.,;:]+$/, "");

export function planPaths(text) {
  const body = String(text ?? "").replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ");
  const paths = new Set();
  for (const match of body.matchAll(QUOTED)) paths.add(clean(match[1]));
  for (const match of body.matchAll(DIRECTORY)) paths.add(clean(match[1]));
  return paths;
}

// The work a ready issue's build would collide with: { issue, path } for
// the first running build or approved, unlanded patch that touches a file
// its plan names, or null.
export function buildOverlap(factory, issue, issues = null) {
  const mine = planPaths(issue.plan);
  if (mine.size === 0) return null;
  for (const other of issues ?? factory.store.listIssues?.() ?? []) {
    if (other.id === issue.id) continue;
    let theirs = null;
    if (other.state === "building") theirs = planPaths(other.plan);
    else if (["approved", "merging", "landing"].includes(other.state)) theirs = new Set(other.patch?.paths ?? []);
    if (!theirs) continue;
    const path = [...mine].find((item) => theirs.has(item));
    if (path) return { issue: other, path };
  }
  return null;
}

export function overlapText(found) {
  const doing = found.issue.state === "building" ? "is building" : "is approved and not landed yet";
  return `waiting for ${found.issue.id}, which ${doing} and changes ${found.path}`;
}
