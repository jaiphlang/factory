// The wording agent CLIs (Claude, Cursor) use when a run stops on a plan or
// rate limit rather than on the work itself.
export const USAGE_LIMIT = /usage limit|session limit|rate.?limit|limit reached|hit your [a-z ]*limit|out of (extra )?usage|quota exceeded|credit balance is too low/i;
