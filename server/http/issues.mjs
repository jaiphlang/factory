// Routes for issues: the list, search, one issue with its history and runs,
// its patch, the actions a human can take on it, delegating it to a child
// factory, and the images issues refer to.

import { createReadStream, statSync } from "node:fs";
import { extname } from "node:path";

import { assertActionFields } from "../core/action-fields.mjs";
import { contentTypeOf } from "../core/attachments.mjs";
import { ActionError, HttpError } from "../core/errors.mjs";
import { isPriority, PRIORITIES } from "../core/priority.mjs";
import { isSuggestedSafety } from "../core/safety.mjs";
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
    safety: issue.safety,
    summary: issue.summary,
    attempts: issue.attempts,
    parent: issue.parent,
    after: issue.after,
    delegated: issue.delegated && { child: issue.delegated.child, issue: issue.delegated.issue, state: issue.delegated.state },
    type: issue.type ?? "change",
    external: issue.external && externalCard(issue.external),
    patch: issue.patch && {
      files: issue.patch.files,
      insertions: issue.patch.insertions,
      deletions: issue.patch.deletions,
      check: issue.patch.check,
    },
    ...(wait?.text ? { waiting: wait.text, ...(wait.kind ? { wait_kind: wait.kind } : {}) } : {}),
    ...(issue.child ? { child: issue.child } : {}),
    ...(issue.hold ? { hold: issue.hold } : {}),
    review_status: issue.review?.status ?? "",
    error: issue.state === "attention"
      ? String(issue.error ?? "").split("\n")[0].slice(0, 200)
      : issue.state === "delegated" && issue.delegated?.error
        ? String(issue.delegated.error).split("\n")[0].slice(0, 200)
        : "",
    created_at: issue.created_at,
    updated_at: issue.updated_at,
  };
}

// Where an issue filed from outside came from, as the API shows it.
// `reported` is the end state a client last marked reported, or "".
function externalCard(external) {
  return {
    type: external.type, id: external.id, url: external.url, trusted: external.trusted,
    ...(external.project ? { project: external.project } : {}),
    ...(external.author ? { author: external.author } : {}),
    reported: external.reported ?? "",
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
async function fileBytes(repo, store, issue, path, side) {
  if (!issue.patch || !issue.patch.paths.includes(path)) throw new HttpError(404, `the patch does not change ${path}`);
  const base = String(issue.patch.base_sha);
  if (!/^[0-9a-f]{7,64}$/.test(base)) throw new HttpError(409, "the patch has no base commit to read the file from");
  let bytes;
  try {
    bytes = side === "before" ? repo.fileAt(base, path) : repo.fileAfter(base, await store.readPatch(issue.id) ?? "", path);
  } catch (error) {
    throw new HttpError(409, `the patch no longer applies on its base: ${String(error.stderr || error.message).trim().split("\n")[0]}`);
  }
  return bytes;
}

// The same file as text for the Full file view.
async function fullFile(repo, store, issue, path, side) {
  const bytes = await fileBytes(repo, store, issue, path, side);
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

// In-memory bytes as a stream: HTTP pipes it, the route tests iterate it.
function bytesStream(bytes) {
  return {
    async *[Symbol.asyncIterator]() { yield bytes; },
    pipe(dest) { dest.end(bytes); return dest; },
  };
}

// One image, audio or video file of a patch as raw bytes, for the Patch panel.
async function mediaFile(repo, store, issue, path, side) {
  const type = MEDIA_TYPES[extname(path).toLowerCase()];
  if (!type) throw new HttpError(415, `${path} is not an image, audio or video file`);
  const bytes = await fileBytes(repo, store, issue, path, side);
  if (bytes === null) throw new HttpError(404, `${path} does not exist ${side === "before" ? "before" : "after"} the patch`);
  if (bytes.length > MAX_MEDIA_BYTES) throw new HttpError(413, `${path} is larger than ${MAX_MEDIA_BYTES / 1_000_000} MB`);
  return { bytes, type };
}

// A stand-in title from the first non-empty line of a message; triage replaces it.
function provisionalTitle(text) {
  const line = text.split("\n").map((entry) => entry.replace(/^[#\s]+/, "").replace(/\s+/g, " ").trim()).find(Boolean) ?? "";
  return line.slice(0, 80).trim();
}

// Optional 1-10 from the form; omitted or null means unset. Anything else is
// refused. Clients from before safety send suggested_risk, read this release
// as 11 minus it; suggested_safety wins when both are sent.
function readSuggestedSafety(body) {
  if (Object.hasOwn(body, "suggested_safety") && body.suggested_safety !== null) {
    if (!isSuggestedSafety(body.suggested_safety)) throw new HttpError(400, "suggested_safety must be an integer from 1 to 10");
    return body.suggested_safety;
  }
  if (!Object.hasOwn(body, "suggested_risk") || body.suggested_risk === null) return "";
  if (!isSuggestedSafety(body.suggested_risk)) throw new HttpError(400, "suggested_risk must be an integer from 1 to 10");
  return 11 - body.suggested_risk;
}

// The source an API client may set. "api" stays api. An audit source is kept,
// and it can only add the human gate. An issue filed from outside takes its
// external type as its source (github). Anything else is stored as a human
// issue, so a client cannot pick a source that removes a gate.
function intakeSource(source, external) {
  const value = String(source ?? "");
  if (external && (value === "" || value === external.type)) return external.type;
  if (value === "api") return "api";
  if (/^audit:[A-Za-z0-9_-]{1,80}$/.test(value)) return value;
  return "human";
}

// The sources the factory uses itself; an external type cannot be one.
const RESERVED_TYPES = ["human", "api", "file", "flows", "sync", "patch", "factory", "parent", "audit"];

// `external` from a client: where an issue filed from outside came from.
// type (a lowercase word: github), id (the tracker's id), url, trusted
// (true only when the client vouches for the author; anything else is
// untrusted, and the patch never merges without a person), and optional
// project and author. Null when the body has none.
function readExternal(body) {
  if (body.external === undefined || body.external === null) return null;
  const given = body.external;
  if (!given || typeof given !== "object" || Array.isArray(given)) throw new HttpError(400, "external must be an object: {type, id, url, trusted}");
  const type = String(given.type ?? "");
  if (!/^[a-z][a-z0-9_-]{0,39}$/.test(type) || RESERVED_TYPES.includes(type) || type.startsWith("audit")) throw new HttpError(400, "external.type must be a lowercase word naming where the issue came from, such as github");
  const id = String(given.id ?? "").trim();
  if (!id || id.length > 200) throw new HttpError(400, "external.id must be the issue's id where it came from, at most 200 characters");
  const url = String(given.url ?? "");
  if (url && !/^https?:\/\/\S{1,2000}$/.test(url)) throw new HttpError(400, "external.url must be an http or https address");
  if (given.trusted !== undefined && typeof given.trusted !== "boolean") throw new HttpError(400, "external.trusted must be true or false");
  const text = (key, limit) => String(given[key] ?? "").replace(/\s+/g, " ").trim().slice(0, limit);
  return { type, project: text("project", 200), id, url, author: text("author", 100), trusted: given.trusted === true, reported: "" };
}

// The issue already filed for the same external issue, if any.
const sameExternal = (store, external) => store.findIssue((issue) => issue.external?.type === external.type
  && (issue.external.project ?? "") === external.project && String(issue.external.id) === external.id);

// Files a submitted patch; a patch that cannot be read is refused with why.
async function submitted(factory, fields) {
  try {
    return await factory.submitPatch(fields);
  } catch (error) {
    if (error instanceof ActionError) throw new HttpError(400, error.message);
    throw error;
  }
}

export async function issueRoutes({ store, factory, runs, repo }, { method, head, id, sub, body, send, image, url, by: actor = "human", principal }) {
  if (head === "attachments") {
    if (!id && method === "POST") {
      const bytes = Buffer.from(String(body.data ?? ""), "base64");
      let name;
      try {
        name = await store.saveAttachment(bytes);
      } catch (error) {
        throw new HttpError(400, error.message);
      }
      // The ledger keeps who added it; Activity does not list an upload.
      await store.logDispatch?.({ at: new Date().toISOString(), kind: "attachment", by: actor, note: `attached ${name}` });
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
      // ?external=<type> lists the issues filed from there; &unreported=1
      // only those that ended and are not marked reported, each with its
      // outcome in plain words (server/factory/outcomes.mjs).
      const type = url?.searchParams.get("external") ?? "";
      const onlyUnreported = url?.searchParams.get("unreported") === "1";
      let issues = store.listIssues();
      if (type) issues = issues.filter((issue) => issue.external?.type === type);
      const ended = (issue) => Boolean(factory?.unreported?.(issue));
      if (onlyUnreported) issues = issues.filter(ended);
      const marks = factory?.shippedMarks?.(issues);
      // One scheduler run for the whole ledger, not the filtered list: a
      // wait depends on the other issues.
      const waits = factory?.allWaits?.();
      const waitOf = (issue) => (waits ? waits[issue.id] ?? null : factory?.waitReason?.(issue));
      return send(200, { issues: issues.map((issue) => ({
        ...issueCard(issue, waitOf(issue)),
        ...shippedField(marks, issue),
        ...(ended(issue) ? { outcome: factory.outcomeMessage(issue) } : {}),
      })) });
    }
    if (!id && method === "POST") {
      const text = String(body.body ?? "");
      const priority = body.priority ?? "";
      if (priority !== "" && !isPriority(priority)) throw new HttpError(400, `priority must be one of ${PRIORITIES.join(", ")}`);
      const suggested_safety = readSuggestedSafety(body);
      const external = readExternal(body);
      const source = intakeSource(body.source, external);
      // An external issue is filed once: the same one again answers 200
      // with the issue already filed.
      const seen = external && sameExternal(store, external);
      if (seen) return send(200, seen);
      // A ready-made patch: its own subject is the title, and the message,
      // when there is one, goes along as a note for triage.
      if (body.patch !== undefined && body.patch !== "") return send(201, await submitted(factory, { text: String(body.patch), name: String(body.name ?? ""), source, priority, suggested_safety, note: text.trim(), external, by: external ? "factory" : actor }));
      const title = String(body.title ?? "").trim() || provisionalTitle(text);
      if (!title) throw new HttpError(400, "a message is required");
      const issue = await store.createIssue({ title, body: text, source, priority, suggested_safety, external, by: external ? "factory" : actor });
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
        has_patch: await store.readPatch(issue.id) !== null,
        base_branch: factory.baseBranch,
        // Each run with what the journal says about it, for the timeline.
        runs: issue.runs.map((run) => {
          const key = runs.keyForRunId(run.run_id, { def: run.def });
          return { ...run, key, summary: key ? runs.summarize(key) : null };
        }),
        cancellable: ACTIVE_STATES.includes(issue.state),
        // Excerpts within today's line limits, also for lists stored before them.
        key_changes: factory.shownKeyChanges(issue),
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
      const patch = await store.readPatch(issue.id);
      if (patch === null) throw new HttpError(404, "no patch for this issue yet");
      return send(200, patch);
    }
    if (sub === "file" && method === "GET") {
      return send(200, await fullFile(repo, store, issue, url.searchParams.get("path") ?? "", url.searchParams.get("side") === "before" ? "before" : "after"));
    }
    if (sub === "raw" && method === "GET") {
      const { bytes, type } = await mediaFile(repo, store, issue, url.searchParams.get("path") ?? "", url.searchParams.get("side") === "before" ? "before" : "after");
      return image(bytesStream(bytes), bytes.length, type, { "cache-control": "no-store", "content-security-policy": "sandbox" });
    }
    // A client that told the issue's origin how it ended marks it, so the
    // outcome is listed as unreported no more.
    if (sub === "reported" && method === "POST") {
      const marked = await factory.markReported(issue, String(body.state ?? ""));
      if (!marked.ok) throw new HttpError(409, marked.error);
      await store.logDispatch?.({ at: new Date().toISOString(), kind: "report", issue: issue.id, by: actor, note: `marked ${issue.id} as reported` });
      return send(200, { id: issue.id, state: issue.state, reported: issue.external.reported });
    }
    if (sub === "delegate" && method === "POST") {
      await factory.delegate(issue.id, String(body.child ?? ""), actor);
      return send(200, store.getIssue(issue.id));
    }
    if (sub === "action" && method === "POST") {
      // Refuse a field this action does not accept before anything changes.
      // `by` is set here, never taken from the client body.
      assertActionFields(typeof body?.action === "string" ? body.action : "", body ?? {});
      // The parent proxy sends via "parent", with the factory token (or with no
      // token at all when this factory is open). That is the only actor a request
      // may name; anyone else is whoever the caller is at this factory.
      const fromParent = principal?.kind === "token" || principal?.kind === "open";
      const by = body.via === "parent" && fromParent ? "parent" : actor;
      if (body.action === "cancel") await factory.cancelIssue(issue.id, by);
      else if (body.action === "undo") await factory.undo(issue.id, by);
      else await factory.act(issue.id, body.action, { ...body, by });
      return send(200, store.getIssue(issue.id));
    }
  }
  return false;
}
