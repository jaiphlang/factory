import assert from "node:assert/strict";
import { test } from "node:test";
import { debounce } from "../lib/debounce.js";
import { arrange, matchesText } from "./issue-filter.js";

const issues = [
  { id: "I-0001", title: "Fix login", created_at: "2026-01-01T00:00:00Z", summary: "Sessions expire" },
  { id: "I-0003", title: "Add export", created_at: "2026-03-01T00:00:00Z" },
  { id: "I-0002", title: "Dark theme", created_at: "2026-02-01T00:00:00Z" },
];
const ids = (list) => list.map((issue) => issue.id);

test("the list is newest first, and oldest first when asked", () => {
  assert.deepEqual(ids(arrange(issues, "", undefined)), ["I-0003", "I-0002", "I-0001"]);
  assert.deepEqual(ids(arrange(issues, "", "desc")), ["I-0003", "I-0002", "I-0001"]);
  assert.deepEqual(ids(arrange(issues, "", "asc")), ["I-0001", "I-0002", "I-0003"]);
});

test("the filter matches title, id and summary; clearing it restores the list", () => {
  assert.deepEqual(ids(arrange(issues, "dark", "desc")), ["I-0002"]);
  assert.deepEqual(ids(arrange(issues, "I-0001", "desc")), ["I-0001"]);
  assert.ok(matchesText(issues[0], "expire"));
  assert.equal(arrange(issues, "  ", "desc").length, 3);
  assert.equal(arrange(issues, "zzz", "desc").length, 0);
});

test("debounce runs once, after the pause", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const seen = [];
  const run = debounce((text) => seen.push(text), 250);
  run("d"); t.mock.timers.tick(200);
  run("da"); t.mock.timers.tick(200);
  assert.deepEqual(seen, []);
  t.mock.timers.tick(50);
  assert.deepEqual(seen, ["da"]);
});
