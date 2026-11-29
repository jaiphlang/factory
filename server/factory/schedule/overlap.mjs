// Builds that would touch the same files wait. A build does not start
// while its plan names a file that an approved patch not landed yet
// changes: that patch lands soon, and building on top of it avoids a
// conflict for Integrate to resolve. A running build holds nothing: builds
// can run for an hour, a plan's paths are only a guess, and Integrate
// replays and resolves conflicts itself.
//
// The hold is an edge of the wait graph (graph.mjs) and gives way to
// `after`: a patch that waits for the build, directly or through other
// `after` links, is not waited for. The dependency wins and Integrate merges
// the overlap.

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
// the first approved, unlanded patch that touches a file its plan names and
// that the graph lets it wait for, or null. The edge is added to `graph`.
export function findOverlap(issue, issues, graph) {
  const mine = planPaths(issue.plan);
  if (mine.size === 0) return null;
  for (const other of issues) {
    if (other.id === issue.id || !["approved", "merging", "landing"].includes(other.state)) continue;
    const theirs = new Set(other.patch?.paths ?? []);
    const path = [...mine].find((item) => theirs.has(item));
    if (path && graph.addHold(issue.id, other.id)) return { issue: other, path };
  }
  return null;
}

export function overlapText(found) {
  const doing = found.issue.state === "building" ? "is building" : "is approved and not landed yet";
  return `waiting for ${found.issue.id}, which ${doing} and changes ${found.path}`;
}
