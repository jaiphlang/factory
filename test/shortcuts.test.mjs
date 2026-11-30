// The keyboard layer: single keys, chords, typing targets, palette ranking.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ariaKeys, neighbourIssue, CHORD_TIMEOUT_MS, filterItems, hintFor, keyLabel, matchKey, pendingScope } from "../web/lib/shortcuts.js";
import { fuzzyScore } from "../web/lib/fuzzy.js";

const commands = [
  { id: "issues", label: "Go to Issues", keys: ["g", "i"] },
  { id: "runs", label: "Go to Runs", keys: ["g", "r"] },
  { id: "help", label: "Show shortcuts", keys: "?" },
  { id: "palette", label: "Open palette", keys: "mod+k" },
  { id: "close", label: "Close", keys: "Escape" },
  { id: "approve", label: "Approve", keys: ["a", "a"], when: () => false },
  { id: "new-issue", label: "New issue", keys: "n" },
  { id: "primary", label: "Submit", keys: "mod+enter" },
];
const key = (k, extra = {}) => ({ key: k, target: { tagName: "BODY" }, ...extra });

test("a single key matches its command", () => {
  assert.equal(matchKey(commands, key("?")).command.id, "help");
  assert.equal(matchKey(commands, key("x")).handled, false);
});

test("n opens a new issue, except while typing in a field", () => {
  assert.equal(matchKey(commands, key("n")).command.id, "new-issue");
  for (const tagName of ["INPUT", "TEXTAREA"]) {
    const typed = matchKey(commands, { key: "n", target: { tagName } });
    assert.equal(typed.command, null);
    assert.equal(typed.handled, false);
  }
});

test("a chord matches on its second key", () => {
  const first = matchKey(commands, key("g"), { pending: null }, 0);
  assert.equal(first.command, null);
  assert.equal(first.handled, true);
  const second = matchKey(commands, key("i"), first.state, 500);
  assert.equal(second.command.id, "issues");
  assert.equal(second.state.pending, null);
});

test("a chord expires after the timeout", () => {
  const first = matchKey(commands, key("g"), { pending: null }, 0);
  assert.equal(matchKey(commands, key("i"), first.state, CHORD_TIMEOUT_MS + 1).command, null);
  assert.equal(matchKey(commands, key("i"), first.state, CHORD_TIMEOUT_MS).command.id, "issues");
});

test("a wrong second key drops the chord", () => {
  const first = matchKey(commands, key("g"), { pending: null }, 0);
  const wrong = matchKey(commands, key("z"), first.state, 100);
  assert.equal(wrong.command, null);
  assert.equal(wrong.state.pending, null);
});

test("typing targets are ignored, except Esc", () => {
  for (const target of [{ tagName: "INPUT" }, { tagName: "TEXTAREA" }, { tagName: "SELECT" }, { tagName: "DIV", isContentEditable: true }]) {
    assert.equal(matchKey(commands, { key: "?", target }).handled, false);
    assert.equal(matchKey(commands, { key: "g", target }).state.pending, null);
    assert.equal(matchKey(commands, { key: "Escape", target }).command.id, "close");
  }
});

test("modifiers that are not declared cancel the match", () => {
  assert.equal(matchKey(commands, key("?", { ctrlKey: true })).command, null);
  assert.equal(matchKey(commands, key("g", { altKey: true })).state.pending, null);
  assert.equal(matchKey(commands, key("?", { shiftKey: true })).command.id, "help");
});

test("mod+k works with Ctrl or Cmd, not with Alt", () => {
  assert.equal(matchKey(commands, key("k", { ctrlKey: true })).command.id, "palette");
  assert.equal(matchKey(commands, key("K", { metaKey: true })).command.id, "palette");
  assert.equal(matchKey(commands, key("k", { ctrlKey: true, altKey: true })).command, null);
  assert.equal(matchKey(commands, key("k")).command, null);
});

test("commands whose `when` is false do not match", () => {
  const first = matchKey(commands, key("a"), { pending: null }, 0);
  assert.equal(first.handled, false);
});

test("key labels", () => {
  assert.equal(keyLabel(commands[0]), "g i");
  assert.equal(keyLabel(commands[3]), "Ctrl K");
  assert.equal(keyLabel(commands[3], true), "⌘ K");
  assert.equal(keyLabel(commands[4]), "Esc");
});

test("compact button labels use glyphs with no space", () => {
  assert.equal(keyLabel(commands[3], false, true), "⌃K");
  assert.equal(keyLabel(commands[3], true, true), "⌘K");
  assert.equal(keyLabel(commands.at(-1), false, true), "⌃↵");
  assert.equal(keyLabel(commands.at(-1), true, true), "⌘↵");
  assert.equal(keyLabel(commands[0], false, true), "g i");
  assert.equal(hintFor(commands, "primary", true, true), "⌘↵");
  assert.equal(hintFor(commands, "primary", false, false), "Ctrl Enter");
});

test("fuzzy filter matches subsequences and ranks tighter matches first", () => {
  assert.equal(fuzzyScore("xyz", "Go to Issues"), null);
  assert.ok(fuzzyScore("gti", "Go to Issues") !== null);
  const items = [{ text: "Show shortcuts" }, { text: "Go to Runs" }, { text: "Runs the schedule" }, { text: "Reject" }];
  assert.equal(filterItems(items, "run")[0].text, "Runs the schedule");
  assert.equal(filterItems(items, "").length, 4);
  assert.equal(filterItems(items, "zzz").length, 0);
});

test("a match at a word start beats one in the middle", () => {
  const items = [{ text: "Undo the merge" }, { text: "Reject issue" }];
  assert.equal(filterItems(items, "iss")[0].text, "Reject issue");
  assert.equal(filterItems([{ text: "xxreject" }, { text: "reject" }], "rej")[0].text, "reject");
});

test("hintFor reads a command's keys, and is null for an unknown id", () => {
  assert.equal(hintFor(commands, "issues"), "g i");
  assert.equal(hintFor(commands, "palette"), "Ctrl K");
  assert.equal(hintFor(commands, "palette", true), "⌘ K");
  assert.equal(hintFor(commands, "nope"), null);
});

test("ariaKeys names single keys only", () => {
  assert.equal(ariaKeys(commands, "palette"), "Control+K Meta+K");
  assert.equal(ariaKeys(commands, "help"), "?");
  assert.equal(ariaKeys(commands, "issues"), null);
  assert.equal(ariaKeys(commands, "nope"), null);
});

test("the tab bar reads Floor, Issues, Schedules, Resources, Factories, Flows, Runs, Settings, Help", async () => {
  const { LINKS } = await import("../web/lib/shortcuts.js");
  assert.deepEqual(LINKS.map(([, label]) => label), ["Floor", "Issues", "Schedules", "Resources", "Factories", "Flows", "Runs", "Settings", "Help"]);
});

test("go-to letters are unique and sit inside each tab label", async () => {
  const { GO_KEYS, LINKS, underlineKey } = await import("../web/lib/shortcuts.js");
  const keys = LINKS.map(([name]) => GO_KEYS[name]);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(GO_KEYS.floor, "f");
  assert.equal(GO_KEYS.flows, "l");
  assert.equal(GO_KEYS.runs, "u");
  assert.equal(GO_KEYS.factories, "a");
  assert.equal(GO_KEYS.help, "h");
  for (const [name, label] of LINKS) {
    const [before, letter, after] = underlineKey(label, GO_KEYS[name]);
    assert.equal(letter.toLowerCase(), GO_KEYS[name]);
    assert.equal(before + letter + after, label);
  }
});

test("f chords open a station", () => {
  const flow = [{ id: "flow-triage", label: "Open Triage", keys: ["f", "t"] }];
  const first = matchKey(flow, key("f"), { pending: null }, 0);
  assert.equal(matchKey(flow, key("t"), first.state, 10).command.id, "flow-triage");
  assert.equal(matchKey(flow, key("z"), first.state, 10).command, null);
  assert.equal(matchKey(flow, key("t"), first.state, CHORD_TIMEOUT_MS + 1).command, null);
  assert.equal(matchKey([...flow, ...commands], key("i"), matchKey([...flow, ...commands], key("g"), { pending: null }, 0).state, 10).command.id, "issues");
});

test("pendingScope names the chord's first key while it is live", () => {
  const commands = [{ id: "a", keys: ["f", "x"] }, { id: "b", keys: ["g", "i"] }];
  const press = (key, state, now) => matchKey(commands, { key, target: {} }, state, now).state;
  assert.equal(pendingScope(press("f", undefined, 0), 10), "f");
  assert.equal(pendingScope(press("g", undefined, 0), 10), "g");
  assert.equal(pendingScope(press("f", undefined, 0), CHORD_TIMEOUT_MS + 1), "");
  assert.equal(pendingScope({ pending: null }), "");
  assert.equal(pendingScope(press("x", press("f", undefined, 0), 10), 20), "");
});

test("mod+Enter triggers the primary button, even from the message box", () => {
  const typed = matchKey(commands, { key: "Enter", ctrlKey: true, target: { tagName: "TEXTAREA" } });
  assert.equal(typed.command.id, "primary");
  assert.equal(keyLabel(commands.at(-1)), "Ctrl Enter");
  assert.equal(keyLabel(commands.at(-1), true), "⌘ Enter");
  assert.equal(matchKey(commands, { key: "Enter", target: { tagName: "TEXTAREA" } }).command, null);
});

test("mod+Enter is off when no primary button is visible", () => {
  const off = [{ id: "primary", label: "Submit", keys: "mod+enter", when: () => false }];
  assert.equal(matchKey(off, { key: "Enter", ctrlKey: true, target: { tagName: "TEXTAREA" } }).command, null);
});

test("Retry is not an issue-action chord; the others stay", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../web/views/commands.js", import.meta.url), "utf8");
  const actions = [...src.matchAll(/\["(\w[\w-]*)", "[^"]+", "(\w)"\]/g)].map((match) => [match[1], match[2]]);
  assert.deepEqual(actions, [
    ["approve", "a"], ["reject", "r"], ["send-back", "b"],
    ["answer", "s"], ["undo", "u"], ["reopen", "o"], ["cancel", "x"],
  ]);
});

test("mod+Enter primaries are the submit actions, not Retry", async () => {
  const { readFileSync } = await import("node:fs");
  const issue = readFileSync(new URL("../web/views/issue.js", import.meta.url), "utf8");
  const issues = readFileSync(new URL("../web/views/issues.js", import.meta.url), "utf8");
  assert.match(issues, /"data-cmd": "send-issue", "data-primary"/);
  for (const name of ["answer", "approve", "send-back"]) {
    assert.match(issue, new RegExp(`"data-cmd": "${name}", "data-primary"`));
  }
  assert.doesNotMatch(issue, /"data-cmd": "retry", "data-primary"/);
  assert.doesNotMatch(issue, /keyAttrs\("primary", "Retry"\)/);
  assert.doesNotMatch(issue, /"issue-retry"/);
});

test("mod+arrow keys: Ctrl or Cmd, not with Shift or Alt, not while typing", () => {
  const nav = [{ id: "prev", label: "Previous issue", keys: "mod+arrowleft" }, { id: "next", label: "Next issue", keys: "mod+arrowright" }];
  assert.equal(matchKey(nav, key("ArrowLeft", { ctrlKey: true })).command.id, "prev");
  assert.equal(matchKey(nav, key("ArrowRight", { metaKey: true })).command.id, "next");
  assert.equal(matchKey(nav, key("ArrowRight", { ctrlKey: true, shiftKey: true })).handled, false);
  assert.equal(matchKey(nav, key("ArrowRight", { ctrlKey: true, altKey: true })).handled, false);
  for (const target of [{ tagName: "TEXTAREA" }, { tagName: "DIV", isContentEditable: true }]) {
    assert.equal(matchKey(nav, { key: "ArrowLeft", ctrlKey: true, target }).handled, false);
  }
  assert.equal(matchKey([{ ...nav[0], when: () => false }], key("ArrowLeft", { ctrlKey: true })).handled, false);
  assert.equal(keyLabel(nav[0]), "Ctrl ←");
  assert.equal(ariaKeys(nav, "next"), "Control+ArrowRight Meta+ArrowRight");
});

test("neighbourIssue follows list order and stops at the ends", () => {
  const ids = ["I-3", "I-2", "I-1"];
  assert.equal(neighbourIssue(ids, "I-2", -1), "I-3");
  assert.equal(neighbourIssue(ids, "I-2", 1), "I-1");
  assert.equal(neighbourIssue(ids, "I-3", -1), null);
  assert.equal(neighbourIssue(ids, "I-1", 1), null);
  assert.equal(neighbourIssue(["I-1"], "I-1", 1), null);
  assert.equal(neighbourIssue(ids, "I-9", 1), null);
});

test("Esc: close wins while the palette is open, cancel otherwise, nothing when neither applies", () => {
  let palette = true;
  let cancellable = true;
  const list = [
    { id: "close", label: "Close", keys: "Escape", when: () => palette },
    { id: "cancel", label: "Cancel", keys: "Escape", when: () => !palette && cancellable },
  ];
  assert.equal(matchKey(list, key("Escape")).command.id, "close");
  palette = false;
  assert.equal(matchKey(list, key("Escape")).command.id, "cancel");
  assert.equal(matchKey(list, { key: "Escape", target: { tagName: "TEXTAREA" } }).command.id, "cancel");
  cancellable = false;
  assert.equal(matchKey(list, key("Escape")).handled, false);
  assert.equal(keyLabel(list[1]), "Esc");
});

test("prev/next follow the cached issue order and are off before a list loads", () => {
  const ids = ["I-2", "I-1", "I-3"];
  assert.equal(neighbourIssue(ids, "I-1", -1), "I-2");
  assert.equal(neighbourIssue(ids, "I-1", 1), "I-3");
  assert.equal(neighbourIssue(ids, "I-3", 1), null);
  assert.equal(neighbourIssue([], "I-1", 1), null);
});
