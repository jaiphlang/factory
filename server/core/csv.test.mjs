import assert from "node:assert/strict";
import { test } from "node:test";

import { csvLine, parseCsv } from "./csv.mjs";

test("a record survives commas, quotes and line breaks", () => {
  const header = csvLine(["at", "note", "by"]);
  const row = csvLine(["2026-01-01", 'said "no", twice\nand left', "human"]);
  assert.equal(row.split("\n").length, 3, "the line break stays inside one quoted field");
  assert.deepEqual(parseCsv(header + row), [{ at: "2026-01-01", note: 'said "no", twice\nand left', by: "human" }]);
});

test("empty values and a missing trailing newline are fine", () => {
  assert.deepEqual(parseCsv("a,b,c\n1,,3"), [{ a: "1", b: "", c: "3" }]);
  assert.deepEqual(parseCsv(""), []);
  assert.equal(csvLine([null, undefined, 0]), ",,0\n");
});
