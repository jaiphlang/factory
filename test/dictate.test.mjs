// Voice dictation: the transcript is inserted at the caret, and browsers
// without speech recognition get no button.

import assert from "node:assert/strict";
import { test } from "node:test";

import { dictationButton, spliceTranscript } from "../web/lib/dictate.js";

test("a transcript goes at the caret with a space when needed", () => {
  assert.deepEqual(spliceTranscript("", 0, 0, " hello "), { value: "hello", cursor: 5 });
  assert.deepEqual(spliceTranscript("fix the", 7, 7, "login bug"), { value: "fix the login bug", cursor: 17 });
  assert.deepEqual(spliceTranscript("a\n", 2, 2, "b"), { value: "a\nb", cursor: 3 });
  assert.deepEqual(spliceTranscript("one XX two", 4, 6, "and"), { value: "one and two", cursor: 7 });
});

test("there is no mic without speech recognition", () => {
  delete globalThis.SpeechRecognition;
  delete globalThis.webkitSpeechRecognition;
  assert.equal(dictationButton({}), null);
});

// A minimal fake DOM and a fake SpeechRecognition drive the real button.
function setup() {
  class Node {}
  class Text extends Node { constructor(t) { super(); this.textContent = t; } }
  class El extends Node {
    constructor(tag) {
      super();
      this.tag = tag; this.attrs = {}; this.listeners = {}; this.className = ""; this.title = ""; this.textContent = "";
      const set = new Set();
      this.classes = set;
      this.classList = { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c) };
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
    append(...nodes) { this.textContent += nodes.map((n) => n.textContent).join(""); }
    click() { for (const fn of this.listeners.click ?? []) fn(); }
  }
  globalThis.Node = Node;
  globalThis.document = { createElement: (t) => new El(t), createTextNode: (t) => new Text(t), documentElement: { lang: "en" } };
  globalThis.Event = class { constructor(type) { this.type = type; } };
  const instances = [];
  globalThis.SpeechRecognition = class {
    constructor() { instances.push(this); this.started = false; }
    start() { this.started = true; }
    stop() { this.started = false; this.onend?.(); }
  };
  const submit = [];
  const field = {
    value: "", selectionStart: 0, selectionEnd: 0, inputs: 0,
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
    dispatchEvent() { this.inputs++; },
    form: { addEventListener: (t, fn) => submit.push(fn) },
  };
  return { instances, field, submit, mic: dictationButton(field) };
}
const result = (transcript, isFinal) => ({ resultIndex: 0, results: [Object.assign([{ transcript }], { isFinal })] });

test("starting shows a listening state and stopping clears it", () => {
  const { instances, mic } = setup();
  mic.button.click();
  assert.equal(instances[0].started, true);
  assert.equal(instances[0].interimResults, true);
  assert.equal(mic.button.attrs["aria-pressed"], "true");
  assert.equal(mic.button.attrs["aria-label"], "Stop dictation");
  assert.equal(mic.button.title, "Stop dictation");
  assert.match(mic.hint.textContent, /^Listening/);
  mic.button.click();
  assert.equal(mic.button.attrs["aria-pressed"], "false");
  assert.equal(mic.button.attrs["aria-label"], "Dictate");
  assert.equal(mic.hint.textContent, "");
});

test("interim speech shows in the hint and only final speech enters the field", () => {
  const { instances, field, mic } = setup();
  mic.button.click();
  instances[0].onresult(result("hel", false));
  assert.equal(mic.hint.textContent, "Hearing: hel");
  assert.equal(field.value, "");
  instances[0].onresult(result("hello", true));
  assert.equal(field.value, "hello");
  assert.equal(field.inputs, 1);
  assert.match(mic.hint.textContent, /^Listening/);
});

test("each error code explains itself and resets the button", () => {
  for (const [code, pattern] of [
    ["not-allowed", /blocked/], ["service-not-allowed", /blocked/], ["no-speech", /No speech/],
    ["audio-capture", /No microphone/], ["network", /unreachable/], ["bad-grammar", /failed \(bad-grammar\)/],
  ]) {
    const { instances, mic } = setup();
    mic.button.click();
    instances[0].onerror({ error: code });
    assert.match(mic.hint.textContent, pattern, code);
    assert.equal(mic.button.attrs["aria-pressed"], "false");
    instances[0].onend?.();
    assert.match(mic.hint.textContent, pattern, `${code} survives the end event`);
  }
});

test("an unexpected end says so, and sending the form clears the state", () => {
  const { instances, mic, submit } = setup();
  mic.button.click();
  instances[0].onend();
  assert.match(mic.hint.textContent, /stopped/);
  assert.equal(mic.button.attrs["aria-pressed"], "false");
  mic.button.click();
  submit[0]();
  assert.equal(mic.hint.textContent, "");
  assert.equal(mic.button.attrs["aria-pressed"], "false");
});
