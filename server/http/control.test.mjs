import assert from "node:assert/strict";
import { test } from "node:test";

import { activityEvents } from "./control.mjs";

const field = (at, name, to) => ({ at, by: "triage", field: name, from: "", to, note: `${name}  → ${to}` });

function storeOf(issues) {
  return { listIssues: () => issues, dispatches: () => [], state: {} };
}

const settle = {
  id: "I-0331",
  title: "Fix macOS failures blocking the real check",
  history: [
    field("2026-01-01T00:00:01Z", "risk", "7"),
    field("2026-01-01T00:00:01Z", "tier", "quick"),
    field("2026-01-01T00:00:01Z", "effort", "medium"),
    { at: "2026-01-01T00:00:02Z", by: "agent", from: "triaging", to: "plan_review", note: "planned; plan needs approval (risk 7)" },
    { at: "2026-01-01T00:00:03Z", by: "human", from: "plan_review", to: "ready", note: "plan approved" },
  ],
};

test("a triage settle is one activity event; plan approved stays its own", () => {
  const events = activityEvents({ store: storeOf([settle]) });
  assert.equal(events.length, 2);
  assert.equal(events[0].text, "plan approved");
  assert.equal(events[0].by, "human");
  assert.equal(events[1].text, "planned; plan needs approval · risk 7 · quick tier · medium effort");
  assert.equal(events[1].by, "agent");
  assert.equal(events[1].issue, "I-0331");
  assert.equal(events[1].title, settle.title);
});

test("two writes of one field in a settle show the value it ended on", () => {
  const issue = {
    id: "I-0001",
    title: "T",
    history: [
      field("2026-01-01T00:00:01Z", "risk", "2"),
      { at: "2026-01-01T00:00:01Z", by: "triage", field: "risk", from: "2", to: "7", note: "risk 2 → 7" },
      { at: "2026-01-01T00:00:02Z", by: "agent", to: "plan_review", note: "planned; plan needs approval (risk 7)" },
    ],
  };
  const events = activityEvents({ store: storeOf([issue]) });
  assert.equal(events.length, 1);
  assert.equal(events[0].text, "planned; plan needs approval · risk 7");
});

test("a field change with no following settle stays its own row", () => {
  const issue = { id: "I-0001", title: "T", history: [field("2026-01-01T00:00:01Z", "risk", "7")] };
  const events = activityEvents({ store: storeOf([issue]) });
  assert.equal(events.length, 1);
  assert.equal(events[0].text, "risk  → 7");
  assert.equal(events[0].by, "triage");
});

test("an event from another issue cannot split a settle across the feed", () => {
  const other = {
    id: "I-0002",
    title: "Other",
    history: [{ at: "2026-01-01T00:00:01.500Z", by: "human", from: "", to: "queued", note: "created from human" }],
  };
  const events = activityEvents({ store: storeOf([settle, other]) });
  const texts = events.map((event) => event.text);
  assert.equal(texts.filter((text) => text.includes("planned; plan needs approval")).length, 1);
  assert.ok(texts.includes("created from human"));
  assert.equal(events.length, 3);
});

test("activity rows without an issue carry the recorded kind or def as a tag", () => {
  const dispatches = [
    { at: "2026-01-01T00:00:01Z", kind: "integrate", by: "factory", note: "integrated I-1: landed I-1" },
    { at: "2026-01-01T00:00:02Z", kind: "run", def: "gitlab-issues", schedule: "hourly", by: "cron" },
    { at: "2026-01-01T00:00:03Z", kind: "ship", by: "human", note: "shipped" },
    { at: "2026-01-01T00:00:04Z", kind: "run", schedule: "hourly", by: "cron" },
    { at: "2026-01-01T00:00:05Z", kind: "batch", by: "factory", note: "old batch row" },
    { at: "2026-01-01T00:00:06Z", kind: "control", by: "human", note: "paused" },
  ];
  const events = activityEvents({ store: { listIssues: () => [], dispatches: () => dispatches, state: {} } });
  assert.deepEqual(events.map((event) => event.tag), ["factory", "integrate", undefined, "ship", "gitlab-issues", "integrate"]);
});
