// Ready-made patches: a git format-patch file (one mail or several) or a
// plain git diff, submitted through the drop folder, New issue or the API.
// The patch is stored as the issue's patch and gated before triage like
// any patch an agent built. A patch that fails a gate goes to a human and
// never reaches an agent.

import { join } from "node:path";

import { isPerson } from "../core/actor.mjs";
import { ActionError } from "../core/errors.mjs";
import { MAIL, PATCH_MAX_BYTES, PATCH_SHOW_LIMIT, forbiddenForChange, inspectPatch, patchFileSizes } from "../core/patch.mjs";
import { clip } from "../core/text.mjs";
import { readInboxText } from "./inbox-file.mjs";

// For stages.mjs, which is at its import cap: whether a thread or history
// entry was made by a person (core/actor.mjs).
export { isPerson };

// What triage reads of the patch inline; it reads the rest from the file.
export const TRIAGE_PATCH_CHARS = 40000;
const STAT_LINES = 60;

// What git format-patch --base writes after the last diff.
const TRAILER = /^(base-commit|prerequisite-patch-id): ([0-9a-f]{40,64})$/;
const NUMBERED = /^Subject: \[[^\]]*?(\d+)\/(\d+)\]/m;

// The mails of a submitted file in the order they apply, and the base its
// base-commit trailer names ("" for none). The mails are put in [PATCH n/m]
// order when every one is numbered, kept in file order otherwise. The
// trailers are dropped: they are not part of any change.
export function splitMails(text) {
  const mails = [];
  let base = "";
  let current = null;
  let inDiff = false;
  for (const line of String(text).split("\n")) {
    if (current === null || MAIL.test(line)) {
      current = [];
      mails.push(current);
      inDiff = false;
    }
    if (line.startsWith("diff --git ")) inDiff = true;
    const trailer = inDiff ? TRAILER.exec(line) : null;
    if (trailer) {
      if (trailer[1] === "base-commit" && !base) base = trailer[2];
      continue;
    }
    current.push(line);
  }
  const texts = mails.map((lines) => lines.join("\n"));
  const numbers = texts.map((mail) => Number(NUMBERED.exec(mail.split("\n\n")[0])?.[1] ?? 0));
  const numbered = texts.length > 1 && numbers.every((n) => n > 0) && new Set(numbers).size === numbers.length;
  const order = texts.map((mail, index) => index);
  if (numbered) order.sort((one, other) => numbers[one] - numbers[other]);
  return { mails: order.map((index) => texts[index]), base };
}

// Why a stored patch may not go to triage, or "": the gates every built
// patch passes.
export function patchProblem(text) {
  if (text === null) return "No patch is stored for this issue.";
  if (Buffer.byteLength(text) > PATCH_MAX_BYTES) return `The patch is over the ${PATCH_MAX_BYTES / 1_000_000} MB the factory accepts.`;
  const facts = inspectPatch(text);
  if (facts.malformed) return `The patch is not one git writes, so git am could apply changes the checks never read: ${facts.malformed}.`;
  if (facts.paths.length === 0) return "The patch changes no file.";
  const bad = forbiddenForChange(facts.paths);
  if (bad.length) return `A patch may not change anything under .jaiph/: those are the factory's own workflows.\n\nThe patch touches:\n${bad.slice(0, 30).map((path) => `- ${path}`).join("\n")}`;
  return "";
}

// Reads a submission into one mail on its base, or throws an ActionError
// that says why it is refused. `trusted`: the mail's author may be the
// commit's author.
function readSubmission(factory, text, name, trusted) {
  if (!text.trim()) throw new ActionError("the patch is empty");
  if (Buffer.byteLength(text) > PATCH_MAX_BYTES) throw new ActionError(`the patch is over the ${PATCH_MAX_BYTES / 1_000_000} MB the factory accepts`);
  const { mails, base: named } = splitMails(text);
  mails.forEach((mail, index) => {
    const which = mails.length > 1 ? `mail ${index + 1} of ${mails.length}` : "the patch";
    const facts = inspectPatch(mail);
    if (facts.malformed) throw new ActionError(`${which} is not one git writes, so git am could apply changes the checks never read: ${facts.malformed}`);
    if (facts.paths.length === 0) throw new ActionError(`${which} changes no file`);
  });
  const infos = mails.map((mail) => factory.repo.mailInfo(mail));
  const base = named && factory.repo.inHistory(named) ? named : factory.repo.head();
  const [first] = infos;
  const title = (first.subject || name.replace(/\.(patch|diff)$/i, "") || "Submitted patch").replace(/\s+/g, " ").trim().slice(0, 200);
  const later = infos.slice(1).map((info) => `${info.subject}${info.message ? `\n\n${info.message}` : ""}`.trim()).filter(Boolean);
  const body = [first.message, ...later].filter(Boolean).join("\n\n");
  const credited = trusted && credits(first);
  const message = [title, body, credited ? "" : trailer("Submitted-by", first)].filter(Boolean).join("\n\n");
  const author = credited ? { author: first.author, email: first.email } : {};
  let squashed;
  try {
    squashed = factory.repo.squashDiffs(base, mails, { ...author, date: first.date, message });
  } catch (error) {
    throw new ActionError(error.message);
  }
  return { title, body, base, author: first.author, email: first.email, credited, ...squashed };
}

// Files a submitted patch as an issue of type "patch" waiting for triage,
// with the patch stored as its patch, and gates it at once. Throws an
// ActionError when the submission cannot be read as a patch.
export async function submitPatch(factory, { text, name = "", source = "human", by = "human", priority = "", suggested_safety = "", note = "", external = null }) {
  const submitted = readSubmission(factory, String(text ?? ""), String(name), !external || Boolean(external.trusted));
  const issue = await factory.store.createIssue({
    title: submitted.title, body: submitted.body, source, by, priority, suggested_safety, external, type: "patch", note: `patch submitted from ${source}${name ? ` (${name})` : ""}`,
  });
  await factory.store.savePatch(issue.id, submitted.text);
  const facts = inspectPatch(submitted.text);
  const bytes = Buffer.byteLength(submitted.text);
  const patch = {
    stage: "submitted",
    base_sha: submitted.base,
    files: facts.paths.length,
    insertions: facts.insertions,
    deletions: facts.deletions,
    paths: facts.paths.slice(0, 200),
    check: "",
    id: facts.id,
    change_id: facts.change,
    run_id: "",
    oversize: bytes > PATCH_SHOW_LIMIT ? { bytes, limit: PATCH_SHOW_LIMIT, largest: patchFileSizes(submitted.text).slice(0, 3) } : null,
    file: String(name),
    stat: submitted.stat.slice(0, 200),
  };
  // Kept apart from the patch, which the check replaces: the page shows
  // where it came from. author and email are as the mail claims them;
  // credited: the commit names them as its author.
  await factory.store.update(issue, (draft, op) => {
    draft.patch = patch;
    draft.submitted = { file: String(name), base_sha: submitted.base, author: submitted.author, email: submitted.email, credited: submitted.credited };
    if (note) op.say(by, "comment", note);
  });
  await factory.refusesSubmitted(issue);
  return issue;
}

// A .patch or .diff file from the drop folder. One that cannot be read as
// a patch still becomes an issue, waiting for you with the reason. A symlink,
// or a path that is not this inbox file, is not read and does not become one.
export async function ingestPatchFile(factory, path, name) {
  const dir = join(factory.store.dir, "inbox");
  const tooBig = `the file is over the ${PATCH_MAX_BYTES / 1_000_000} MB the factory accepts`;
  let text;
  try {
    text = readInboxText(dir, name, { maxBytes: PATCH_MAX_BYTES, tooBig, givenPath: path });
    return await factory.submitPatch({ text, name, source: "file", by: "file" });
  } catch (error) {
    if (!(error instanceof ActionError)) throw error;
    const issue = await factory.store.createIssue({ title: `Submitted patch ${name}`, source: "file", by: "file", type: "patch", note: `patch submitted from file (${name})` });
    await factory.needsAttention(issue, "queued", `${name} was refused: ${error.message}. Fix it and drop it in the inbox again.`, "submitted patch refused");
    return issue;
  }
}

// The gate before triage. A queued patch issue whose stored patch fails
// it goes to you with the reason. Returns true when it was refused.
// Before the tick schedules: a queued submitted patch that fails a gate goes
// to a person, so triage never takes it. The scheduler reads which ones were
// (schedule/state.mjs); reading state never writes.
export async function refuseSubmittedPatches(factory, issues) {
  factory.refusedPatches = new Set();
  for (const issue of issues) {
    if (issue.state === "queued" && issue.type === "patch" && (await factory.refusesSubmitted(issue))) factory.refusedPatches.add(issue.id);
  }
}

export async function refusesSubmitted(factory, issue) {
  if (issue.type !== "patch") return false;
  const problem = patchProblem(await factory.store.readPatch(issue.id));
  if (!problem) return false;
  await factory.needsAttention(issue, "queued", `${problem}\n\nA submitted patch that fails a gate never reaches an agent. Submit a corrected patch, or reject this issue.`, `submitted patch refused before triage: ${problem.split("\n")[0]}`);
  return true;
}

// What triage reads for a patch issue: the patch itself as the body,
// clipped, and a section for the context with the diffstat and the path
// of the whole patch, which triage reads when the body is clipped.
export async function patchTriageInput(factory, issue) {
  const text = await factory.store.readPatch(issue.id) ?? "";
  const facts = issue.patch ?? {};
  const stat = facts.stat ?? (facts.paths ?? []).map((path) => [path, "?", "?"]);
  const lines = stat.slice(0, STAT_LINES).map(([path, insertions, deletions]) => `${path} | +${insertions} -${deletions}`);
  if (stat.length > STAT_LINES) lines.push(`... and ${stat.length - STAT_LINES} more file(s)`);
  const clipped = text.length > TRIAGE_PATCH_CHARS;
  const section = [
    `<submitted_patch file="${await factory.handoff(issue, "triage")}" base="${facts.base_sha ?? ""}" clipped="${clipped ? "yes" : "no"}">`,
    `${facts.files ?? stat.length} file(s) changed, +${facts.insertions ?? 0} -${facts.deletions ?? 0}`,
    ...lines,
    "</submitted_patch>",
  ].join("\n");
  return { body: clip(text, TRIAGE_PATCH_CHARS), section };
}

// Who a submitted patch's commit names. The control plane writes it into
// the stored mail, and landing (git am) keeps the mail's author; the
// factory is always the committer. The mail's author is the commit's author
// only when the source is trusted (the UI, the API with the token, the drop
// folder) and git cannot misread the name or address. Otherwise the factory
// is the author and the claimed name a "Submitted-by:" trailer.
const credits = ({ author = "", email = "" }) => {
  const name = oneLine(author);
  return Boolean(name) && name.length <= 200 && !/[<>]/.test(name) && email.length <= 254 && /^[^\s<>@]+@[^\s<>@]+$/.test(email);
};
const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

// A trailer naming the submitter as the mail gives them, or "" for none.
function trailer(key, { author = "", email = "" }) {
  const who = [oneLine(author), oneLine(email) && `<${oneLine(email)}>`].filter(Boolean).join(" ").slice(0, 300);
  return who ? `${key}: ${who}` : "";
}

// The mail a run produced for a patch issue, rewritten with the authorship
// the factory gave the submission. The check's mail keeps the stored
// mail's author, date and message. A build is an agent's work, so its mail
// has the factory as author and the submitter as a trailer: "Co-authored-by:"
// when the submission credited them, "Submitted-by:" when not. A mail git
// would not write is returned as it is, for the gates to refuse.
export async function authoredPatch(factory, issue, text, stage, base) {
  if (issue.type !== "patch" || !issue.submitted || inspectPatch(text).malformed) return text;
  let meta;
  if (stage === "built") {
    const info = factory.repo.mailInfo(text);
    const key = issue.submitted.credited ? "Co-authored-by" : "Submitted-by";
    meta = { message: [info.subject, info.message, trailer(key, issue.submitted)].filter(Boolean).join("\n\n") };
  } else {
    const stored = await factory.store.readPatch(issue.id);
    if (!stored) return text;
    const info = factory.repo.mailInfo(stored);
    meta = { author: info.author, email: info.email, date: info.date, message: [info.subject, info.message].filter(Boolean).join("\n\n") };
  }
  try {
    return factory.repo.squashDiffs(base, [text], meta).text;
  } catch (error) {
    throw new Error(`could not keep the submitted patch's authorship: ${error.message}`);
  }
}

// The note a patch issue's build gets with its plan. A submitted patch is
// built only when you send it to build (its check failed, or you asked for
// changes): it is the previous attempt, and the build keeps it.
export const SUBMITTED_NOTE = "### Submitted patch\nThis issue is a patch submitted ready-made. It is the previous attempt in the task directory: keep it, and change only what the check command or the requested changes need. Never rebuild it from this description.";
