// Who may do what once accounts are on: three roles and one table.
//
// viewer reads. approver adds the decisions on an issue, filing and
// attachments, and asking the assistant (it spends run budget). admin adds
// everything else. Any write this table does not name needs admin, so a new
// route is closed until someone opens it here. docs/configuration.md#accounts is the owner.

export const ROLES = ["viewer", "approver", "admin"];

// issue actions an approver may take; cancel is the cancel-an-issue button.
const APPROVER_ACTIONS = new Set(["approve_plan", "revise_plan", "approve", "request_changes", "answer", "comment", "reject", "cancel"]);

export const isRole = (value) => ROLES.includes(value);

// The higher of two roles; "" is no access.
export const higher = (a, b) => (ROLES.indexOf(a) >= ROLES.indexOf(b) ? a || "" : b);

// Whether `role` is at least `needed`. No role never is.
export const atLeast = (role, needed) => ROLES.indexOf(role ?? "") >= 0 && ROLES.indexOf(role) >= ROLES.indexOf(needed);

// The role a request needs: `call` is { method, head, id, sub, body }.
export function requiredRole({ method, head, id, sub, body }) {
  // Tokens are an admin's to list and manage.
  if (head === "tokens") return "admin";
  if (method === "GET" || method === "HEAD") return "viewer";
  const action = typeof body?.action === "string" ? body.action : "";
  // Signing out is for anyone signed in.
  if (head === "logout") return "viewer";
  if (head === "issues" && !id) return "approver";
  if (head === "issues" && sub === "action") return APPROVER_ACTIONS.has(action) ? "approver" : "admin";
  if (head === "attachments" && !id) return "approver";
  if (head === "assistant" && !id) return "approver";
  // A decision on an issue of a child factory, forwarded by this one.
  if (head === "children") return APPROVER_ACTIONS.has(action) && action !== "cancel" ? "approver" : "admin";
  return "admin";
}
