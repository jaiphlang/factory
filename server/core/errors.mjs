// The errors a caller is expected to cause. The HTTP layer turns each into a
// status code; anything else is a bug and becomes a 500.

// A request the factory understood but cannot do in the current state.
export class ActionError extends Error {}

// An issue changed between reading it and writing it: store.update's
// `expect` no longer holds. A conflict, like any action in the wrong state.
export class LedgerConflict extends ActionError {}

// A path or file under .jaiph that may not be opened or written.
export class FileError extends Error {}

// An invalid skill, or an invalid change to one.
export class SkillError extends Error {}

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
