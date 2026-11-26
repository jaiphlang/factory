// Turns a raw failure into one plain sentence and a next step. The raw text is
// kept for a Details disclosure, never shown by default. Unknown failures get
// a short generic sentence. See docs/pipeline.md ("Plain error messages").

import { clip } from "./text.mjs";

// The same line repeated (a crash loop prints it every second) is kept once,
// with a count.
export function dedupeLines(text) {
  const out = [];
  const counts = new Map();
  for (const line of String(text ?? "").split("\n").map((l) => l.trimEnd()).filter((l) => l.trim())) {
    if (counts.has(line)) {
      counts.set(line, counts.get(line) + 1);
      continue;
    }
    counts.set(line, 1);
    out.push(line);
  }
  return out.map((line) => (counts.get(line) > 1 ? `${line} (×${counts.get(line)})` : line)).join("\n");
}

const WORKER = /^(.*?) exited with code (\S+) before listening/m;

function workerSentence(raw) {
  const who = WORKER.exec(raw)?.[1]?.trim() || "A worker";
  if (/E_ENV_MISSING/.test(raw)) {
    const flow = /([\w./-]+\.jh)\b/.exec(raw)?.[1];
    const key = (raw.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g) ?? []).find((word) => word !== "E_ENV_MISSING");
    return `The ${who} could not start: ${flow ?? "a flow"} needs ${key ?? "an environment key"}, which this installation does not grant. Remove the \`use\` from the flow, or ship and restart the factory so the grant is live.`;
  }
  if (/pull access denied|No such image|Unable to find image|image .* not (?:found|known)/i.test(raw)) return missingImage(raw);
  return `The ${who} stopped before it was ready. Check Details, fix the cause, then restart the factory.`;
}

function workerTimeout(raw) {
  const who = /^(.*?) timed out on [A-Z]+ \/\S+/m.exec(raw)?.[1]?.trim() || "worker";
  return `The ${who} timed out. Check it or restart it.`;
}

function missingImage(raw) {
  const image = /(?:image|pull)\s+['"]?([\w./:-]+:[\w.-]+|[\w./-]+)['"]?/i.exec(raw)?.[1];
  return `The worker image${image ? ` ${image}` : ""} is not on this machine. Build or pull it, then restart the factory.`;
}

const RULES = [
  [/exited with code \S+ before listening/, workerSentence],
  [/pull access denied|No such image|Unable to find image|image .* not (?:found|known)/i, missingImage],
  [/index\.lock|Unable to create '.*\.lock'|another git process/i, () => "Git is locked by another process. Wait for it to finish; if none is running, delete the stale .lock file in the repository's .git folder."],
  [/stash/i, () => "Git could not stash or restore changes. Commit or discard the uncommitted changes in your checkout, then try again."],
  [/(?:: (?:command )?not found|spawn \S+ ENOENT|is not recognized)/i, (raw) => {
    const name = /(?:sh: \d+: |bash: (?:line \d+: )?)?([\w./-]+): (?:command )?not found/.exec(raw)?.[1] ?? /spawn (\S+) ENOENT/.exec(raw)?.[1];
    return `The check command${name ? ` (${name})` : ""} was not found. Install it, or change the check command in Settings.`;
  }],
  [/^(.*?) timed out on [A-Z]+ \/\S+/m, workerTimeout],
];

// -> { sentence, details, known }. `details` is the raw text, with repeated
// lines folded; it is empty when the sentence already says everything.
export function explainError(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return { sentence: "", details: "", known: false };
  const details = clip(dedupeLines(text), 3000);
  for (const [test, say] of RULES) {
    if (test.test(text)) return { sentence: say(text), details, known: true };
  }
  return { sentence: "The factory hit an unexpected error. Check Details; if it keeps happening, an issue is opened for it.", details, known: false };
}
