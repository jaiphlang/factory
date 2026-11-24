// Masks what looks like a credential in text the control plane hands to an
// agent: NAME=value pairs whose name says secret, bearer and basic
// credentials, and tokens with a well-known prefix. It errs on the side of
// masking; the factory's own tokens are never put in such text at all.

export const REDACTED = "[redacted]";

const NAMED = /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?)[A-Za-z0-9_]*)(=|:\s*)("[^"]*"|'[^']*'|\S+)/gi;
const SCHEME = /\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/g;
const PREFIXED = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16})/g;
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi;

export function redactSecrets(text) {
  return String(text ?? "")
    .replace(NAMED, (_, name, separator) => `${name}${separator}${REDACTED}`)
    .replace(SCHEME, (_, scheme) => `${scheme} ${REDACTED}`)
    .replace(PREFIXED, REDACTED)
    .replace(URL_PASSWORD, (_, user) => `${user}${REDACTED}@`);
}
