// What may go into the path of a GitHub API request that carries a token.
// The GitHub import flow (flows/schedules/github_issues.jh, github_path) applies
// the same rules in Python; test/github-names.test.mjs runs both on the same
// cases. The format is stated in docs/schedules.md#import-schedules.

const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

export const PROJECT_REFUSAL = "project must be a GitHub owner/repo, such as acme/widgets.";
export const NUMBER_REFUSAL = "number must be a GitHub issue number, digits only.";

// { owner, repo } of an owner/repo text, or null when it is not one.
export function githubProject(text) {
  const parts = String(text ?? "").split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (!OWNER.test(owner) || !REPO.test(repo) || repo === "." || repo === "..") return null;
  return { owner, repo };
}

export const isIssueNumber = (text) => /^[0-9]+$/.test(String(text ?? ""));

// `/repos/<owner>/<repo>` with each part encoded; throws on an invalid project.
export function repoPath(text) {
  const project = githubProject(text);
  if (!project) throw new Error(PROJECT_REFUSAL);
  return `/repos/${encodeURIComponent(project.owner)}/${encodeURIComponent(project.repo)}`;
}
