// The status each issue stage returns first in its result
// (docs/contract.md). The factory branches on status alone. A result
// without one of these statuses is a failed run: there is no fallback to
// older result fields.

export const STATUSES = {
  triage: ["planned", "split", "needs_info", "declined"],
  build: ["built", "needs_info", "failed"],
  review: ["approve", "reject", "unsure"],
};

const NAMES = { triage: "triage", build: "build", review: "agent review" };

// The result's status, or an Error naming what came back instead.
export function statusOf(stage, result) {
  const allowed = STATUSES[stage];
  const status = result && typeof result === "object" ? result.status : undefined;
  if (typeof status === "string" && allowed.includes(status)) return status;
  const got = status === undefined ? "no status" : `the status ${JSON.stringify(status).slice(0, 80)}`;
  throw new Error(`The ${NAMES[stage]} returned ${got}; it must be one of ${allowed.join(", ")}. Every stage result starts with its status (docs/contract.md): check the stage's file in the workflows.`);
}

// A run stored before the rename names the check "merge" (stored stage id).
export function stageKey(stage) {
  return stage === "merge" ? "check" : stage; // stored stage id
}
