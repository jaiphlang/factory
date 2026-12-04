// Every call to the ledger's writes, and to the server's own async functions,
// is awaited, returned, chained, or marked `void` on purpose: an async write
// nobody waits for lets the caller go on as if it had happened
// (docs/ledger-store.md). The store's guard catches a write left floating
// when a test reaches it; this reads every source file, reached or not.

import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WRITES = ["update", "transition", "say", "saveIssue", "createIssue", "saveState", "logDispatch", "addActive", "removeActive", "savePatch", "saveAttachment", "readPatch", "logRows"];
// The workers and the workspace never reach the ledger; their own async
// functions share names with others (start, stop, run), so they are not read.
const SKIP = /^server\/(workers|workspace)\//;
// Names too common to tell an async function's call from another's.
const COMMON = new Set(["run", "main", "start", "stop", "request"]);

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [relative(root, path)];
  });
}

const sources = walk(join(root, "server")).filter((path) => path.endsWith(".mjs") && !path.endsWith(".test.mjs") && !SKIP.test(path));
const text = new Map(sources.map((path) => [path, readFileSync(join(root, path), "utf8")]));

// The async functions each file declares, and every exported one, which the
// factory reaches as its methods (factory.name, this.name in a topic).
const declared = new Map([...text].map(([path, source]) => [path, new Set([...source.matchAll(/^(?:export )?async function (\w+)|^ {2}async (\w+)\(/gm)].map((match) => match[1] ?? match[2]))]));
const asyncNames = new Set([...text.values()].flatMap((source) => [...source.matchAll(/^export async function (\w+)|^ {2}async (\w+)\(/gm)].map((match) => match[1] ?? match[2])));
for (const name of COMMON) asyncNames.delete(name);

// The names a file imports that are async where they come from.
function importedAsync(path, source) {
  const names = new Set();
  for (const match of source.matchAll(/import \{([^}]*)\} from "(\.[^"]+)"/g)) {
    const from = declared.get(relative(root, resolve(root, dirname(path), match[2])));
    if (!from) continue;
    for (const part of match[1].split(",")) {
      const [name, alias] = part.trim().split(/\s+as\s+/);
      if (name && from.has(name)) names.add(alias ?? name);
    }
  }
  return names;
}

// What may come right before an async call on its line.
const HANDLED_BEFORE = /(?:\bawait|\breturn|\bvoid|=>|\bPromise\.(?:all|allSettled|race)\(\[?|=>\s*\([^{]*|\byield)\s*\(?\s*$/;

function unawaited(path, source) {
  declared.set(path, declared.get(path) ?? new Set([...source.matchAll(/^(?:export )?async function (\w+)/gm)].map((match) => match[1])));
  const store = new RegExp(`(?<![\\w.])((?:[\\w]+\\.)*store\\??)\\.(${WRITES.join("|")})(?:\\?\\.)?\\(`, "g");
  const local = declared.get(path);
  const bare = new Set([...importedAsync(path, source), ...local]);
  const topic = path.startsWith("server/factory/");
  const own = new RegExp(`(?<![\\w.])((?:factory|this|ctx\\.factory)\\??\\.)?(${[...new Set([...asyncNames, ...bare])].join("|")})(?:\\?\\.)?\\(`, "g");
  const found = [];
  const lines = source.split("\n");
  // Inside a Promise.all([ ... ]) that spans lines, every call is awaited.
  let inAll = false;
  lines.forEach((line, index) => {
    const code = line.trim();
    if (inAll) {
      if (/^\]\)/.test(code)) inAll = false;
      return;
    }
    if (/\bPromise\.(all|allSettled|race)\(\[\s*$/.test(code)) {
      inAll = true;
      return;
    }
    if (code.startsWith("//") || code.startsWith("*") || /^(export\s+)?(async\s+)?function\b|^async \w+\(|^\w+\([^)]*\)\s*\{|^(import|export)\b/.test(code)) return;
    for (const pattern of [store, own]) {
      for (const match of line.matchAll(pattern)) {
        if (pattern === own) {
          const via = match[1] ?? "";
          if (!via && !bare.has(match[2])) continue;
          // this.name is the factory's method only in a topic; elsewhere it is the file's own.
          if (via.startsWith("this") && !topic && !local.has(match[2])) continue;
          if (via && !via.startsWith("this") && !asyncNames.has(match[2])) continue;
        }
        const before = line.slice(0, match.index);
        if (HANDLED_BEFORE.test(before)) continue;
        const after = line.slice(match.index + match[0].length);
        if (/\)\s*\.(then|catch|finally)\(/.test(after) || /^[^)]*\)\s*\{/.test(after)) continue;
        // A chain that goes on on the next line: .catch, .then or .finally.
        if (/\)\s*$/.test(after) && /^\s*\.(then|catch|finally)\(/.test(lines[index + 1] ?? "")) continue;
        found.push(`${path}:${index + 1}: ${code.slice(0, 120)}`);
      }
    }
  });
  return found;
}

test("every ledger write and every call to an async function in the server is awaited", () => {
  assert.ok(asyncNames.size > 50, "the async functions were read");
  const found = [...text].flatMap(([path, source]) => unawaited(path, source));
  assert.deepEqual(found, [], `await these, return them, or mark them void on purpose:\n${found.join("\n")}`);
});

// Inside try, a returned promise that rejects skips the catch: return await.
function returnedInTry(path, source) {
  const calls = new RegExp(`^return (?!await\\b)(?:(?:factory|this|ctx\\.factory)\\??\\.(?:${[...asyncNames].join("|")})|[\\w.]*store\\??\\.(?:${WRITES.join("|")}))(?:\\?\\.)?\\(`);
  const lines = source.split("\n");
  const found = [];
  lines.forEach((line, index) => {
    if (!/\btry \{\s*$/.test(line)) return;
    const indent = line.length - line.trimStart().length;
    for (let next = index + 1; next < lines.length; next += 1) {
      const inner = lines[next];
      if (inner.length - inner.trimStart().length <= indent && inner.trim().startsWith("}")) break;
      if (calls.test(inner.trim())) found.push(`${path}:${next + 1}: ${inner.trim().slice(0, 120)}`);
    }
  });
  return found;
}

test("a call returned inside try is awaited, so its failure reaches the catch", () => {
  const found = [...text].flatMap(([path, source]) => returnedInTry(path, source));
  assert.deepEqual(found, [], `write return await:\n${found.join("\n")}`);
  const sample = ["async function submitted(factory) {", "  try {", "    return factory.submitPatch({});", "  } catch {", "    return null;", "  }", "}"].join("\n");
  assert.equal(returnedInTry("server/http/x.mjs", sample).length, 1);
});

test("the check finds a write or an async call left floating, and lets the handled ones be", () => {
  const source = [
    "async function settle(factory, issue) {",
    "  factory.needsAttention(issue, \"ready\", \"x\", \"y\");",
    "  factory.store.update(issue, (draft) => draft);",
    "  if (factory.refusesPaths(issue)) return;",
    "  await factory.needsAttention(issue, \"ready\", \"x\", \"y\");",
    "  void factory.store.saveState();",
    "  factory.store.logDispatch({}).catch(() => {});",
    "  return factory.store.say(issue, \"factory\", \"comment\", \"done\");",
    "  await Promise.all([",
    "    factory.store.logRows(\"history\"),",
    "  ]);",
    "}",
  ].join("\n");
  const found = unawaited("server/factory/example.mjs", source).map((line) => Number(line.split(":")[1]));
  assert.deepEqual(found, [2, 3, 4]);
});

// Tests write to stores too, and a write a test does not await can fail
// after the test has ended (server/boot.test.mjs had two). Only store writes
// are looked for here: tests reuse common names for helpers of their own.
// Handled besides await and return: assert.rejects, a promise kept in a
// variable to await later, and a line marked "on purpose".
const tests = [...walk(join(root, "server")), ...walk(join(root, "test"))].filter((path) => path.endsWith(".test.mjs") && path !== "test/awaited.test.mjs");

function floatingWrites(path, source) {
  const store = new RegExp(`(?<![\\w.])((?:[\\w]+\\.)*store\\??)\\.(${WRITES.join("|")})(?:\\?\\.)?\\(`, "g");
  const found = [];
  const lines = source.split("\n");
  lines.forEach((line, index) => {
    const code = line.trim();
    if (code.startsWith("//") || /\bon purpose\b/.test(line) || /\bon purpose\b/.test(lines[index - 1] ?? "")) return;
    for (const match of line.matchAll(store)) {
      const before = line.slice(0, match.index);
      if (HANDLED_BEFORE.test(before) || /assert\.rejects\(\s*$|=\s*$|\bPromise\.(all|allSettled|race)\(/.test(before)) continue;
      if (/\)\s*\.(then|catch|finally)\(/.test(line.slice(match.index + match[0].length))) continue;
      found.push(`${path}:${index + 1}: ${code.slice(0, 120)}`);
    }
  });
  return found;
}

test("every store write in a test is awaited, so its failure fails that test", () => {
  assert.ok(tests.length > 100, "the tests were read");
  const found = tests.flatMap((path) => floatingWrites(path, readFileSync(join(root, path), "utf8")));
  assert.deepEqual(found, [], `await these, or mark them "on purpose":\n${found.join("\n")}`);
  const sample = ["  ctx.store.saveState();", "  await ctx.store.saveState();", "  await assert.rejects(store.update(issue, late), /x/);", "  const first = store.update(issue);"].join("\n");
  assert.deepEqual(floatingWrites("server/x.test.mjs", sample).map((line) => Number(line.split(":")[1])), [1]);
});

