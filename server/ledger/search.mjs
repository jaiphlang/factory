// The search index: which issues hold which words. A derived cache of the
// issue files, stored next to them as search-index.json. It is never edited
// by hand and is safe to delete: a missing, unreadable or stale index is
// rebuilt from the issue files, one file at a time.
//
//   { "version": 1,
//     "issues": { "I-0007": { "title": "Fix the flaky retry test", "stamp": "812:1767225600000" } },
//     "words":  { "retry": ["I-0007"], "flaky": ["I-0007"], ... } }
//
// `stamp` is the size and modification time of the issue file the entry was
// read from, so a file edited while the factory was stopped is read again.
// That is also why a save may write the index a moment later: until it is
// written, the stamps say which files the index on disk has not seen.
//
// The files are checked against the stamps once per process, at the first
// search. After that the saves keep the index current, and a search only
// checks that the index file is still there.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

import { fuzzyScore } from "../../web/lib/fuzzy.js";

const VERSION = 1;
const WORD = /[\p{L}\p{N}_]+/gu;
// The texts of an issue that a snippet is taken from, in the order they are tried.
const BODY_FIELDS = ["summary", "body", "plan", "question", "feedback"];
const SNIPPET_BEFORE = 40;
const SNIPPET_AFTER = 100;
// Rows kept for issues that match in their text, so weak fuzzy title matches
// on a large ledger do not crowd them out.
const TEXT_ROWS = 3;
// Saves come in bursts; the whole index is written once the burst is over.
const WRITE_DELAY_MS = 1000;

// The lowercase whole words of a text.
export const wordsOf = (text) => String(text ?? "").toLowerCase().match(WORD) ?? [];

const bodyTexts = (issue) => [...BODY_FIELDS.map((field) => issue[field]), ...(issue.thread ?? []).map((message) => message.text)];

// Every word search can find an issue by.
export function issueWords(issue) {
  return new Set([issue.id, issue.title, ...bodyTexts(issue)].flatMap(wordsOf));
}

// A line of context around the first of `terms` in the issue's request, plan
// or conversation, or "" when none of them holds one.
export function snippetOf(issue, terms) {
  const wanted = new Set(terms);
  for (const text of bodyTexts(issue)) {
    const value = String(text ?? "");
    const hit = [...value.matchAll(WORD)].find((match) => wanted.has(match[0].toLowerCase()));
    if (!hit) continue;
    const start = Math.max(0, hit.index - SNIPPET_BEFORE);
    const end = Math.min(value.length, hit.index + hit[0].length + SNIPPET_AFTER);
    const line = value.slice(start, end).replace(/\s+/g, " ").trim();
    return `${start > 0 ? "…" : ""}${line}${end < value.length ? "…" : ""}`;
  }
  return "";
}

export class SearchIndex {
  // `files.list()` names every issue file as [{ id, stamp }];
  // `files.read(id)` parses one.
  constructor(path, files) {
    this.path = path;
    this.files = files;
    this.issues = null; // id -> { title, stamp }
    this.postings = null; // word -> Set of ids
    this.words = null; // id -> its words, to take them out again
    this.dirty = false;
    this.timer = null;
    this.onDisk = false; // the index file holds what is in memory, as of the last write
    this.checked = false; // the issue files were checked against the stamps
  }

  load() {
    if (this.issues) return;
    let data = null;
    try {
      data = JSON.parse(readFileSync(this.path, "utf8"));
    } catch {
      // Missing or unreadable: it is rebuilt from the files.
    }
    this.issues = new Map();
    this.postings = new Map();
    this.words = new Map();
    if (data?.version !== VERSION) return;
    this.onDisk = true;
    for (const [id, meta] of Object.entries(data.issues ?? {})) {
      this.issues.set(id, { title: String(meta.title ?? ""), stamp: String(meta.stamp ?? "") });
      this.words.set(id, []);
    }
    for (const [word, ids] of Object.entries(data.words ?? {})) {
      const known = ids.filter((id) => this.issues.has(id));
      this.postings.set(word, new Set(known));
      for (const id of known) this.words.get(id).push(word);
    }
  }

  // Writes the index now, if it changed. A failure leaves it to be written
  // with the next change, or rebuilt from the files.
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty) return;
    try {
      this.write();
      this.dirty = false;
      this.onDisk = true;
    } catch (error) {
      console.warn(`search index not written: ${error.message}`);
    }
  }

  write() {
    const words = {};
    for (const [word, ids] of this.postings) words[word] = [...ids];
    const data = { version: VERSION, issues: Object.fromEntries(this.issues), words };
    const temp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(data));
    renameSync(temp, this.path);
  }

  drop(id) {
    for (const word of this.words.get(id) ?? []) {
      const ids = this.postings.get(word);
      ids?.delete(id);
      if (ids?.size === 0) this.postings.delete(word);
    }
    this.issues.delete(id);
    this.words.delete(id);
  }

  set(issue, stamp) {
    this.drop(issue.id);
    const words = [...issueWords(issue)];
    for (const word of words) {
      if (!this.postings.has(word)) this.postings.set(word, new Set());
      this.postings.get(word).add(issue.id);
    }
    this.issues.set(issue.id, { title: String(issue.title ?? ""), stamp });
    this.words.set(issue.id, words);
  }

  // Records one issue as just saved to a file with this stamp. The index
  // file follows shortly after.
  put(issue, stamp) {
    this.load();
    this.set(issue, stamp);
    this.dirty = true;
    this.timer ??= setTimeout(() => this.flush(), WRITE_DELAY_MS);
    this.timer.unref?.();
  }

  // Brings the index in line with the files, once per process: reads each
  // file that is new or changed since it was indexed, and forgets issues
  // whose file is gone. An index file deleted since is rebuilt from scratch.
  // One that cannot be written is not: the index in memory stays current.
  refresh() {
    const deleted = this.onDisk && !existsSync(this.path);
    if (this.checked && !deleted) return;
    if (deleted) {
      this.issues = null;
      this.onDisk = false;
    }
    this.load();
    if (!this.onDisk) this.dirty = true;
    const present = new Set();
    for (const { id, stamp } of this.files.list()) {
      present.add(id);
      if (this.issues.get(id)?.stamp === stamp) continue;
      try {
        // The file's name is the id, whatever a hand edit put in its header.
        this.set({ ...this.files.read(id), id }, stamp);
        this.dirty = true;
      } catch (error) {
        console.warn(`search index skips ${id}: ${error.message}`);
      }
    }
    for (const id of [...this.issues.keys()]) {
      if (present.has(id)) continue;
      this.drop(id);
      this.dirty = true;
    }
    this.checked = true;
    this.flush();
  }

  // Issues for a query, best first: [{ id, title, snippet }]. Id and title
  // match fuzzily, as the palette matches commands, and rank first; the rest
  // hold every word of the query as a whole word somewhere in the issue, and
  // keep up to TEXT_ROWS rows. Only the issues returned with a snippet are
  // read from their files.
  search(query, limit = 8) {
    if (!String(query).trim()) return [];
    this.refresh();
    const terms = [...new Set(wordsOf(query))];
    const titled = [];
    for (const [id, { title }] of this.issues) {
      const score = fuzzyScore(query, `${id} ${title}`);
      if (score !== null) titled.push({ id, title, score });
    }
    titled.sort((a, b) => b.score - a.score || (a.id < b.id ? 1 : -1));
    const seen = new Set(titled.map((hit) => hit.id));
    const textOnly = this.holding(terms).filter((id) => !seen.has(id)).sort().reverse();
    const titleRows = Math.min(titled.length, limit - Math.min(textOnly.length, TEXT_ROWS, limit));
    const results = titled.slice(0, titleRows).map(({ id, title }) => ({ id, title, snippet: "" }));
    for (const id of textOnly.slice(0, limit - results.length)) {
      let snippet = "";
      try {
        snippet = snippetOf(this.files.read(id), terms);
      } catch {
        // Gone since the refresh: the title is enough.
      }
      results.push({ id, title: this.issues.get(id).title, snippet });
    }
    return results;
  }

  // The ids of the issues that hold every one of the words.
  holding(terms) {
    if (terms.length === 0) return [];
    const [rarest, ...others] = terms.map((term) => this.postings.get(term) ?? new Set()).sort((a, b) => a.size - b.size);
    return [...rarest].filter((id) => others.every((ids) => ids.has(id)));
  }
}
