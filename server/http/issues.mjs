// Routes for issues: the list, search, one issue with its history and runs,
// its patch, the actions a human can take on it, delegating it to a child
// factory, and the images issues refer to.

import { createReadStream, statSync } from "node:fs";
import { extname } from "node:path";
import { Readable } from "node:stream";

import { contentTypeOf } from "../core/attachments.mjs";
import { ActionError, HttpError } from "../core/errors.mjs";
import { isPriority, PRIORITIES } from "../core/priority.mjs";
import { isSuggestedRisk } from "../core/risk.mjs";
import { ACTIVE_STATES } from "../ledger/index.mjs";

// The short form of an issue used in lists. `reason` is { kind, text } from
// waitReason, or omitted to use whatever the issue already carries.
export function issueCard(issue, reason) {
  const wait = reason === undefined
    ? (issue.waiting ? { kind: issue.wait_kind ?? "", text: issue.waiting } : null)
    : reason;
  return {
    id: issue.id,
    title: issue.title,
    state: issue.state,
    source: issue.source,
    kind: issue.kind,
    priority: issue.priority,
    risk: issue.risk,
    summary: issue.summary,
    attempts: issue.attempts,
    parent: issue.parent,
    after: issue.after,
    delegated: issue.delegated && { child: issue.delegated.child, issue: issue.delegated.issue, state: issue.delegated.state },
    type: issue.type ?? "change",
    external: issue.external && { type: issue.external.type, id: issue.external.id, url: issue.external.url, trusted: issue.external.trusted },
    patch: issue.patch && {
      files: issue.patch.files,
      insertions: issue.patch.insertions,
      deletions: issue.patch.deletions,
      check: issue.patch.check,
    },
    ...(wait?.text ? { waiting: wait.text, ...(wait.kind ? { wait_kind: wait.kind } : {}) } : {}),
    ...(issue.child ? { child: issue.child } : {}),
    ...(issue.hold ? { hold: issue.hold } : {}),
    recommendation: issue.review?.recommendation ?? "",
    error: issue.state === "attention"
      ? String(issue.error ?? "").split("\n")[0].slice(0, 200)
      : issue.state === "delegated" && issue.delegated?.error
        ? String(issue.delegated.error).split("\n")[0].slice(0, 200)
        : "",
    created_at: issue.created_at,
    updated_at: issue.updated_at,
  };
}

// { shipped: { commit, at } } once a ship carried the issue's commit, else
// nothing: shipped is derived from the recorded ships, never stored.
function shippedField(marks, issue) {
  const mark = issue.commit ? marks?.get(issue.commit) : null;
  return mark ? { shipped: mark } : {};
}

// Parts of one split, predecessor first, so the list is the chain.
function chainOrder(cards) {
  const ids = new Set(cards.map((card) => card.id));
  const follow = new Map();
  for (const card of cards) if (ids.has(card.after)) follow.set(card.after, card);
  const ordered = [];
  const seen = new Set();
  const walk = (card) => {
    if (!card || seen.has(card.id)) return;
    seen.add(card.id);
    ordered.push(card);
    walk(follow.get(card.id));
  };
  for (const card of cards) if (!ids.has(card.after)) walk(card);
  for (const card of cards) walk(card);
  return ordered;
}

function card(store, id) {
  const issue = store.getIssue(id);
  return issue ? issueCard(issue) : null;
}

// One file of an issue's patch as bytes: as it was on the patch's base
// ("before") or with the patch applied ("after"); null when it does not exist then.
function fileBytes(repo, store, issue, path, side) {
  if (!issue.patch || !issue.patch.paths.includes(path)) throw new HttpError(404, `the patch does not change ${path}`);
  const base = String(issue.patch.base_sha);
  if (!/^[0-9a-f]{7,64}$/.test(base)) throw new HttpError(409, "the patch has no base commit to read the file from");
  let bytes;
  try {
    bytes = side === "before" ? repo.fileAt(base, path) : repo.fileAfter(base, store.readPatch(issue.id) ?? "", path);
  } catch (error) {
    throw new HttpError(409, `the patch no longer applies on its base: ${String(error.stderr || error.message).trim().split("\n")[0]}`);
  }
  return bytes;
}

// The same file as text for the Full file view.
function fullFile(repo, store, issue, path, side) {
  const bytes = fileBytes(repo, store, issue, path, side);
  if (bytes === null) return { path, side, missing: true };
  if (bytes.subarray(0, 8000).includes(0)) return { path, side, binary: true, size: bytes.length };
  if (bytes.length > 2_000_000) return { path, side, too_large: true, size: bytes.length };
  return { path, side, text: bytes.toString("utf8") };
}

// The media types a patch's files may be served as; anything else is refused.
const MEDIA_TYPES = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".svg": "image/svg+xml", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".mp4": "video/mp4", ".webm": "video/webm",
};
const MAX_MEDIA_BYTES = 10_000_000;
// As many issues as the palette shows rows.
const SEARCH_LIMIT = 8;

// One image, audio or video file of a patch as raw bytes, for the Patch panel.
function mediaFile(repo, store, issue, path, side) {
  const type = MEDIA_TYPES[extname(path).toLowerCase()];
  if (!type) throw new HttpError(415, `${path} is not an image, audio or video file`);
  const bytes = fileBytes(repo, store, issue, path, side);
  if (bytes === null) throw new HttpError(404, `${path} does not exist ${side === "before" ? "before" : "after"} the patch`);
  if (bytes.length > MAX_MEDIA_BYTES) throw new HttpError(413, `${path} is larger than ${MAX_MEDIA_BYTES / 1_000_000} MB`);
  return { bytes, type };
}

// A stand-in title from the first non-empty line of a message; triage replaces it.
function provisionalTitle(text) {
  const line = text.split("\n").map((entry) => entry.replace(/^[#\s]+/, "").replace(/\s+/g, " ").trim()).find(Boolean) ?? "";
  return line.slice(0, 80).trim();
}

// Optional 1-10 from the form; omitted or null means unset. Anything else is refused.
function readSuggestedRisk(body) {
  if (!Object.hasOwn(body, "suggested_risk") || body.suggested_risk === null) return "";
  if (!isSuggestedRisk(body.suggested_risk)) throw new HttpError(400, "suggested_risk must be an integer from 1 to 10");
  return body.suggested_risk;
}

// The source an API client may set. "api" stays api. An audit source is kept,
// and it can only add the human gate. Anything else is stored as a human
// issue, so a client cannot pick a source that removes a gate.
function intakeSource(source) {
  const value = String(source ?? "");
  if (value === "api") return "api";
  if (/^audit:[A-Za-z0-9_-]{1,80}$/.test(value)) return value;
  return "human";
}

// Files a submitted patch; a patch that cannot be read is refused with why.
function submitted(factory, fields) {
  try {
    return factory.submitPatch(fields);
  } catch (error) {
    if (error instanceof ActionError) throw new HttpError(400, error.message);
    throw error;
  }
}

export async function issueRoutes({ store, factory, runs, repo }, { method, head, id, sub, body, send, image, url }) {
  if (head === "attachments") {
    if (!id && method === "POST") {
      const bytes = Buffer.from(String(body.data ?? ""), "base64");
      let name;
      try {
        name = store.saveAttachment(bytes);
      } catch (error) {
        throw new HttpError(400, error.message);
      }
      return send(201, { name, ref: `attachments/${name}` });
    }
    if (id && method === "GET") {
      const path = store.attachmentPath(id);
      if (!path) throw new HttpError(404, `no such attachment: ${id}`);
      return image(createReadStream(path), statSync(path).size, contentTypeOf(id));
    }
  }
  // The palette's issue search: a short ranked list, read from the search
  // index rather than the issues list.
  if (head === "search" && !id && method === "GET") {
    return send(200, { results: store.searchIssues(String(url.searchParams.get("q") ?? "").slice(0, 200), SEARCH_LIMIT) });
  }
  if (head === "issues") {
    if (!id && method === "GET") {
      const issues = store.listIssues();
      const marks = factory?.shippedMarks?.(issues);
      return send(200, { issues: issues.map((issue) => ({ ...issueCard(issue, factory?.waitReason?.(issue)), ...shippedField(marks, issue) })) });
    }
    if (!id && method === "POST") {
      const text = String(body.body ?? "");
      const priority = body.priority ?? "";
      if (priority !== "" && !isPriority(priority)) throw new HttpError(400, `priority must be one of ${PRIORITIES.join(", ")}`);
      const suggested_risk = readSuggestedRisk(body);
      const source = intakeSource(body.source);
      // A ready-made patch: its own subject is the title, and the message,
      // when there is one, goes along as a note for triage.
      if (body.patch !== undefined && body.patch !== "") return send(201, submitted(factory, { text: String(body.patch), name: String(body.name ?? ""), source, priority, suggested_risk, note: text.trim() }));
      const title = String(body.title ?? "").trim() || provisionalTitle(text);
      if (!title) throw new HttpError(400, "a message is required");
      const issue = store.createIssue({ title, body: text, source, priority, suggested_risk });
      return send(201, issue);
    }
    const issue = store.getIssue(id);
    if (!issue) throw new HttpError(404, `no such issue: ${id}`);
    if (!sub && method === "GET") {
      const reason = factory?.waitReason?.(issue);
      const payload = {
        ...issue,
        ...(reason?.text ? { waiting: reason.text, ...(reason.kind ? { wait_kind: reason.kind } : {}) } : {}),
        ...shippedField(factory?.shippedMarks?.([issue]), issue),
        has_patch: store.readPatch(issue.id) !== null,
        base_branch: factory.baseBranch,
        // Each run with what the journal says about it, for the timeline.
        runs: issue.runs.map((run) => {
          const key = runs.keyForRunId(run.run_id, { def: run.def });
          return { ...run, key, summary: key ? runs.summarize(key) : null };
        }),
        cancellable: ACTIVE_STATES.includes(issue.state),
        // Every open issue that waits for this one, down the whole chain.
        dependents: factory.dependentsOf(issue.id).map((other) => ({ id: other.id, title: other.title, state: other.state })),
        // The issues triage connected this one to.
        related: {
          parent: issue.parent ? card(store, issue.parent) : null,
          after: issue.after ? card(store, issue.after) : null,
          children: chainOrder((issue.children ?? []).map((child) => card(store, child)).filter(Boolean)),
          blocks: store.listIssues().filter((other) => other.after === issue.id && other.id !== issue.id).map(issueCard),
        },
      };
      if (!reason) {
        delete payload.waiting;
        delete payload.wait_kind;
      }
      delete payload.severity;
      return send(200, payload);
    }
    if (sub === "patch" && method === "GET") {
      const patch = store.readPatch(issue.id);
      if (patch === null) throw new HttpError(404, "no patch for this issue yet");
      return send(200, patch);
    }
    if (sub === "file" && method === "GET") {
      return send(200, fullFile(repo, store, issue, url.searchParams.get("path") ?? "", url.searchParams.get("side") === "before" ? "before" : "after"));
    }
    if (sub === "raw" && method === "GET") {
      const { bytes, type } = mediaFile(repo, store, issue, url.searchParams.get("path") ?? "", url.searchParams.get("side") === "before" ? "before" : "after");
      return image(Readable.from([bytes]), bytes.length, type, { "cache-control": "no-store", "content-security-policy": "sandbox" });
    }
    if (sub === "delegate" && method === "POST") {
      await factory.delegate(issue.id, String(body.child ?? ""));
      return send(200, store.getIssue(issue.id));
    }
    if (sub === "action" && method === "POST") {
      // The parent proxy sends via "parent". That is the only actor a request
      // may name; anything else is the human at this factory.
      const by = body.via === "parent" ? "parent" : "human";
      if (body.action === "cancel") await factory.cancelIssue(issue.id);
      else if (body.action === "undo") await factory.undo(issue.id, by);
      else await factory.act(issue.id, body.action, { ...body, by });
      return send(200, store.getIssue(issue.id));
    }
  }
  return false;
}
