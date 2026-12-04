import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { Store } from "./index.mjs";
import { issueWords, snippetOf, wordsOf } from "./search.mjs";

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function ledger() {
  const dir = mkdtempSync(join(tmpdir(), "search-"));
  dirs.push(dir);
  return dir;
}

// A store with three issues; the parser word is only in I-0002's request.
async function seeded(dir = ledger()) {
  const store = new Store(dir);
  await store.createIssue({ title: "Fix the flaky retry test", body: "Fails one run in ten." });
  await store.createIssue({ title: "Speed up startup", body: "Loading is slow.\nThe tokenizer in the parser allocates per line.", plan: "### Goal\nCache the grammar tables." });
  const third = await store.createIssue({ title: "Rename the settings page", body: "Settings should be Preferences." });
  await store.say(third, "human", "answer", "Keep the URL; only the grammar label changes.");
  store.index.flush();
  return store;
}

// Counts the issue files search reads.
function counting(store) {
  const reads = [];
  const read = store.index.files.read;
  store.index.files.read = (id) => {
    reads.push(id);
    return read(id);
  };
  return reads;
}

const ids = (results) => results.map((result) => result.id);

test("words are lowercase whole words from every text search reads", async () => {
  assert.deepEqual(wordsOf("Fix the Parser's TOKENIZER, v2_beta!"), ["fix", "the", "parser", "s", "tokenizer", "v2_beta"]);
  const words = issueWords({
    id: "I-0007", title: "Title", summary: "Summary", body: "Request", plan: "Plan", question: "Question", feedback: "Feedback", error: "Stacktrace",
    thread: [{ text: "Conversation" }],
  });
  for (const word of ["i", "0007", "title", "summary", "request", "plan", "question", "feedback", "conversation"]) assert.ok(words.has(word), word);
  assert.equal(words.has("stacktrace"), false);
});

test("a snippet is the text around the first word that matched", async () => {
  const issue = { body: `${"x ".repeat(60)}the parser allocates\nper line ${"y ".repeat(80)}`, thread: [] };
  const snippet = snippetOf(issue, ["parser"]);
  assert.match(snippet, /^….*the parser allocates per line.*…$/);
  assert.ok(snippet.length < 160);
  assert.equal(snippetOf({ body: "parsers", thread: [] }, ["parser"]), "");
});

test("a word only in an issue's request or plan finds it, with a snippet", async () => {
  const store = await seeded();
  const [hit, ...rest] = store.searchIssues("tokenizer");
  assert.deepEqual(rest, []);
  assert.equal(hit.id, "I-0002");
  assert.equal(hit.title, "Speed up startup");
  assert.match(hit.snippet, /The tokenizer in the parser/);
  assert.deepEqual(ids(store.searchIssues("TABLES")), ["I-0002"]);
});

test("every word is required, as a whole word", async () => {
  const store = await seeded();
  assert.deepEqual(ids(store.searchIssues("grammar")), ["I-0003", "I-0002"]);
  assert.deepEqual(ids(store.searchIssues("grammar label")), ["I-0003"]);
  assert.deepEqual(ids(store.searchIssues("grammar nowhere")), []);
  assert.deepEqual(ids(store.searchIssues("tokeniz")), [], "a partial word finds nothing");
  assert.deepEqual(store.searchIssues("  "), []);
});

test("an id or title match ranks above a body-only match, without a snippet", async () => {
  const store = await seeded();
  await store.createIssue({ title: "Grammar of error messages", body: "Short sentences." });
  const results = store.searchIssues("grammar");
  assert.deepEqual(ids(results), ["I-0004", "I-0003", "I-0002"]);
  assert.equal(results[0].snippet, "");
  assert.ok(results[1].snippet);
  assert.deepEqual(ids(store.searchIssues("I-0001")), ["I-0001"]);
  assert.equal(store.searchIssues("flky rtry")[0].id, "I-0001", "titles match fuzzily, as before");
});

test("weak title matches leave rows for issues that match in their text", async () => {
  const store = await seeded();
  // Each title holds the letters of "parser" in order, far apart.
  for (let n = 0; n < 10; n++) await store.createIssue({ title: `Put a red arrow beside the error ${n}`, body: "Nothing else." });
  const results = store.searchIssues("parser");
  assert.equal(results.length, 8);
  assert.deepEqual(ids(results.slice(-1)), ["I-0002"], "the text match is kept, after the title matches");
  assert.ok(results.slice(0, -1).every((result) => result.snippet === ""));
});

test("the issue files are checked once per process, not on every search", async () => {
  const store = await seeded();
  let listed = 0;
  const list = store.index.files.list;
  store.index.files.list = () => {
    listed++;
    return list();
  };
  store.searchIssues("tokenizer");
  store.searchIssues("grammar");
  await store.createIssue({ title: "Later", body: "A word like ocelot." });
  assert.deepEqual(ids(store.searchIssues("ocelot")), ["I-0004"], "a save reaches search without a check");
  assert.equal(listed, 1);
});

test("an index file that cannot be written is not rebuilt on every search", async (t) => {
  t.mock.method(console, "warn", () => {});
  const dir = ledger();
  mkdirSync(join(dir, "search-index.json"), { recursive: true });
  await seeded(dir);
  const store = new Store(dir);
  const reads = counting(store);
  assert.deepEqual(ids(store.searchIssues("retry")), ["I-0001"]);
  assert.deepEqual(reads, ["I-0001", "I-0002", "I-0003"], "the first search reads each file once");
  reads.length = 0;
  assert.deepEqual(ids(store.searchIssues("tokenizer")), ["I-0002"]);
  assert.deepEqual(reads, ["I-0002"], "later searches read only their matches");
});

test("search opens only the issue files it returns with a snippet", async () => {
  const store = await seeded();
  store.searchIssues("x");
  const reads = counting(store);
  store.searchIssues("tokenizer");
  assert.deepEqual(reads, ["I-0002"]);
  reads.length = 0;
  store.searchIssues("retry");
  assert.deepEqual(reads, [], "a title match is answered from the index");
});

test("a deleted index is rebuilt from the files on the next search", async () => {
  const store = await seeded();
  const path = join(store.dir, "search-index.json");
  assert.ok(existsSync(path));
  rmSync(path);
  const reads = counting(store);
  assert.deepEqual(ids(store.searchIssues("tokenizer")), ["I-0002"]);
  assert.deepEqual(reads, ["I-0001", "I-0002", "I-0003", "I-0002"], "each file once to rebuild, then only the match");
  assert.ok(JSON.parse(readFileSync(path, "utf8")).words.tokenizer);
});

test("an issue file edited while the factory was stopped is read again", async () => {
  const dir = ledger();
  await seeded(dir);
  const file = join(dir, "issues", "I-0001.md");
  writeFileSync(file, readFileSync(file, "utf8").replace("Fails one run in ten.", "Fails on the zeppelin runner."));
  const restarted = new Store(dir);
  const reads = counting(restarted);
  assert.deepEqual(ids(restarted.searchIssues("zeppelin")), ["I-0001"]);
  assert.deepEqual(reads, ["I-0001", "I-0001"]);
  assert.deepEqual(ids(restarted.searchIssues("one")), [], "the old text is gone");
});

test("a corrupt index is rebuilt", async () => {
  const dir = ledger();
  await seeded(dir);
  writeFileSync(join(dir, "search-index.json"), "{ not json");
  assert.deepEqual(ids(new Store(dir).searchIssues("tokenizer")), ["I-0002"]);
});

test("a failed index update does not lose the issue save", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const dir = ledger();
  mkdirSync(join(dir, "search-index.json"), { recursive: true });
  const store = new Store(dir);
  const issue = await store.createIssue({ title: "Saved anyway", body: "The quokka request." });
  store.index.flush();
  store.index.put = () => {
    throw new Error("disk full");
  };
  await store.update(issue, (draft) => {
    draft.plan = "A plan about wombats.";
  });
  const text = readFileSync(join(dir, "issues", "I-0001.md"), "utf8");
  assert.match(text, /quokka/);
  assert.match(text, /wombats/);
  assert.ok(warn.mock.callCount() >= 2);
  assert.deepEqual(ids(new Store(dir).searchIssues("wombats")), ["I-0001"], "search still reads the file");
});
